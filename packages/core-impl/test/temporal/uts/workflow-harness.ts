/**
 * The workflow harness of the Temporal UTS (uts/temporal/helpers/workflow_harness.md in the specification repo): a
 * local Temporal server and a worker whose Ably activities are stubs that record their input and return canned
 * results. Each test's body is a workflow of its own in ./workflows.
 */

import { randomUUID } from 'crypto';
import * as path from 'path';
import { Context } from '@temporalio/activity';
import {
  WorkflowFailedError,
  type WorkflowHandle,
  type WorkflowHandleWithFirstExecutionRunId,
} from '@temporalio/client';
import { ApplicationFailure, defaultPayloadConverter, type Duration } from '@temporalio/common';
import { tsToMs } from '@temporalio/common/lib/time';
import { temporal } from '@temporalio/proto';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  DefaultLogger,
  Worker,
  type InjectedSinks,
  type WorkerOptions,
  type WorkflowBundleWithSourceMap,
} from '@temporalio/worker';
import { ActivityNames } from '../../../src/platform/temporal/src/common/activities';
import { installTestRuntime } from '../temporal-test-helpers';
import type { RecorderSinks } from '../workflow/workflows/interceptors';

const EventType = temporal.api.enums.v1.EventType;
export type HistoryEvent = temporal.api.history.v1.IHistoryEvent;

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function splitId(id: string): { base: string; index: number } {
  const separator = id.lastIndexOf(':');
  return { base: id.slice(0, separator), index: Number(id.slice(separator + 1)) };
}

export type Responder = (input: any) => unknown;
export type Responders = Record<string, Responder>;

export interface ActivityCall {
  name: string;
  input: any;
  isLocal: boolean;
  startToCloseTimeoutMs: number;
}

export interface ScheduledActivity {
  name: string;
  input: any;
  summary: unknown;
  startToCloseTimeoutMs: number;
  heartbeatTimeoutMs: number | null;
  retry: { initialIntervalMs?: number; maximumIntervalMs?: number; maximumAttempts?: number } | null;
  attempts: number;
}

export interface WorkflowRun<R = any> {
  workflowId: string;
  handle: WorkflowHandle;
  result: R;
  failure: WorkflowFailedError | null;
  /** The failure of a failed workflow task, from the history. */
  taskFailure: temporal.api.failure.v1.IFailure | null;
  calls: ActivityCall[];
  scheduled: ScheduledActivity[];
  events: HistoryEvent[];
  /** Replays the history on fresh workflow code, and returns the input of each activity it schedules. */
  replayInputs(): Promise<unknown[]>;
}

/** Raises an Ably failure from a responder, as the worker does for an Ably error (TMPF1). */
export function ablyFailure(details: { code: number | null; message: string }, nonRetryable = true): never {
  throw ApplicationFailure.create({ type: 'AblyError', message: details.message, nonRetryable, details: [details] });
}

function emptyPage() {
  return { items: [], links: {} };
}

/** The default stub results, from the workflow harness. */
const DEFAULTS: Responders = {
  [ActivityNames.publish]: ({ messages }) => ({
    serials: (messages as { id?: string }[]).map((message) => message.id ?? null),
  }),
  [ActivityNames.history]: emptyPage,
  [ActivityNames.getMessageVersions]: emptyPage,
  [ActivityNames.presenceGet]: emptyPage,
  [ActivityNames.presenceHistory]: emptyPage,
  [ActivityNames.annotationsGet]: emptyPage,
  [ActivityNames.pushDeviceRegistrationsList]: emptyPage,
  [ActivityNames.pushChannelSubscriptionsList]: emptyPage,
  [ActivityNames.pushChannelSubscriptionsListChannels]: emptyPage,
  [ActivityNames.status]: ({ channel }) => ({ channelId: channel }),
  [ActivityNames.getMessage]: ({ serialOrMessage }) => ({ serial: serialOrMessage, name: 'got' }),
  [ActivityNames.updateMessage]: () => ({ versionSerial: 'v1' }),
  [ActivityNames.deleteMessage]: () => ({ versionSerial: 'v1' }),
  [ActivityNames.appendMessage]: () => ({ versionSerial: 'v1' }),
  [ActivityNames.patchMessage]: () => ({ versionSerial: 'v1' }),
  [ActivityNames.objectGet]: () => ({}),
  [ActivityNames.objectPublish]: ({ channel }) => ({ messageId: 'm1', channel, objectIds: [] }),
  [ActivityNames.time]: () => 1700000000000,
  [ActivityNames.request]: () => ({ items: [], links: {}, statusCode: 200, success: true, headers: {} }),
  [ActivityNames.batchPublish]: ({ specs }) => {
    const result = () => ({ successCount: 0, failureCount: 0, results: [] });
    return Array.isArray(specs) ? specs.map(result) : result();
  },
  [ActivityNames.batchPresence]: () => [],
  [ActivityNames.pushDeviceRegistrationsSave]: ({ argument }) => argument,
  [ActivityNames.pushChannelSubscriptionsSave]: ({ argument }) => argument,
  [ActivityNames.pushCreateApnsBroadcast]: ({ argument }) => argument,
  [ActivityNames.pushDeviceRegistrationsGet]: ({ argument }) => ({ id: argument }),
};

export interface WorkflowTestEnvOptions {
  /** Extra activities, such as a stub relay activity, keyed by name. */
  activities?: Record<string, (...args: any[]) => Promise<unknown>>;
  /** Replaces the stub Ably activities, for example with a plugin's real ones. */
  plugins?: WorkerOptions['plugins'];
  stubAblyActivities?: boolean;
}

export class WorkflowTestEnv {
  private env!: TestWorkflowEnvironment;
  private bundle!: WorkflowBundleWithSourceMap;
  private worker!: Worker;
  private workerRun!: Promise<void>;
  readonly taskQueue = `uts-temporal-${randomUUID()}`;
  private readonly responders = new Map<string, Responders>();
  private readonly calls = new Map<string, ActivityCall[]>();
  private replayed: unknown[] | undefined;
  /** Activities registered alongside the stubs. A subclass may add to them before `start()`. */
  protected readonly extraActivities: Record<string, (...args: any[]) => Promise<unknown>>;

  constructor(private readonly options: WorkflowTestEnvOptions = {}) {
    this.extraActivities = { ...options.activities };
  }

  get client() {
    return this.env.client;
  }

  /** Starts the local server and the worker. Call from `before`. */
  async start(): Promise<void> {
    installTestRuntime();
    this.env = await TestWorkflowEnvironment.createLocal();
    this.bundle = await bundleWorkflowCode({
      workflowsPath: path.join(__dirname, 'workflows', 'index.ts'),
      workflowInterceptorModules: [path.join(__dirname, '..', 'workflow', 'workflows', 'interceptors.ts')],
      logger: new DefaultLogger('WARN'),
    });
    const stubs = this.options.stubAblyActivities === false ? {} : this.stubActivities();
    this.worker = await Worker.create({
      connection: this.env.nativeConnection,
      namespace: this.env.namespace ?? 'default',
      taskQueue: this.taskQueue,
      workflowBundle: this.bundle,
      activities: { ...stubs, ...this.extraActivities },
      plugins: this.options.plugins,
      sinks: this.sinks(),
    });
    this.workerRun = this.worker.run();
  }

  /** Stops the worker and the server. Call from `after`. */
  async stop(): Promise<void> {
    if (this.worker) {
      this.worker.shutdown();
      await this.workerRun;
    }
    await this.env?.teardown();
  }

  private stubActivities(): Record<string, (input?: unknown) => Promise<unknown>> {
    return Object.fromEntries(
      Object.values(ActivityNames).map((name) => [
        name,
        async (input?: unknown) => {
          const { info } = Context.current();
          const workflowId = info.workflowExecution?.workflowId ?? '';
          this.recordCall(workflowId, {
            name,
            input: input === undefined ? null : input,
            isLocal: info.isLocal,
            startToCloseTimeoutMs: info.startToCloseTimeoutMs,
          });
          const responder = this.responders.get(workflowId)?.[name] ?? DEFAULTS[name];
          return responder ? responder(input ?? null) : undefined;
        },
      ]),
    );
  }

  private sinks(): InjectedSinks<RecorderSinks> {
    return {
      recorder: {
        scheduled: {
          fn: (_info, _activityType, args) => {
            this.replayed?.push(args[0]);
          },
          callDuringReplay: true,
        },
      },
    };
  }

  protected recordCall(workflowId: string, call: ActivityCall): void {
    const calls = this.calls.get(workflowId) ?? [];
    this.calls.set(workflowId, calls);
    calls.push(call);
  }

  /** The stub activity calls of a workflow. */
  callsFor(workflowId: string): ActivityCall[] {
    return this.calls.get(workflowId) ?? [];
  }

  /** Starts `workflow` with `args`, with the stub activities answering per `responders`. */
  async startWorkflow(
    workflow: string,
    args: unknown[] = [],
    responders: Responders = {},
    workflowId = `${workflow}-${randomUUID()}`,
    // The server caps an activity's timeouts at the workflow's execution timeout, so a workflow whose activities have
    // longer timeouts, such as the relay's, needs a longer one.
    workflowExecutionTimeout: Duration = '60 seconds',
  ): Promise<WorkflowHandleWithFirstExecutionRunId> {
    this.responders.set(workflowId, responders);
    return this.env.client.workflow.start(workflow, {
      taskQueue: this.taskQueue,
      workflowId,
      args,
      workflowExecutionTimeout,
    });
  }

  /** Runs `workflow` until it closes, or until its first workflow task fails, in which case it is terminated. */
  async runWorkflow<R = any>(
    workflow: string,
    args: unknown[] = [],
    responders: Responders = {},
  ): Promise<WorkflowRun<R>> {
    const handle = await this.startWorkflow(workflow, args, responders);
    return this.awaitRun<R>(handle);
  }

  async awaitRun<R = any>(handle: WorkflowHandle): Promise<WorkflowRun<R>> {
    const workflowId = handle.workflowId;
    let result: R = undefined as R;
    let failure: WorkflowFailedError | null = null;
    let taskFailure: temporal.api.failure.v1.IFailure | null = null;
    let settled = false;
    const outcome = handle.result().then(
      (value) => {
        result = value as R;
        settled = true;
      },
      (err) => {
        settled = true;
        if (err instanceof WorkflowFailedError) {
          failure = err;
        } else {
          throw err;
        }
      },
    );
    const deadline = Date.now() + 60_000;
    while (!settled && Date.now() < deadline) {
      const failed = ((await handle.fetchHistory()).events ?? []).find(
        (event) => event.eventType === EventType.EVENT_TYPE_WORKFLOW_TASK_FAILED,
      );
      if (failed) {
        taskFailure = failed.workflowTaskFailedEventAttributes?.failure ?? {};
        await handle.terminate('UTS: the workflow task failed');
        await outcome.catch(() => undefined);
        failure = null;
        break;
      }
      await Promise.race([outcome, new Promise((resolve) => setTimeout(resolve, 100))]);
    }
    if (!settled && !taskFailure) {
      throw new Error(`workflow ${workflowId} did not close`);
    }
    const history = await handle.fetchHistory();
    const events = history.events ?? [];
    return {
      workflowId,
      handle,
      result,
      failure,
      taskFailure,
      calls: this.callsFor(workflowId),
      scheduled: scheduledActivities(events),
      events,
      replayInputs: async () => {
        this.replayed = [];
        try {
          await Worker.runReplayHistory({ workflowBundle: this.bundle, sinks: this.sinks() }, history, workflowId);
          return this.replayed;
        } finally {
          this.replayed = undefined;
        }
      },
    };
  }
}

function msOrNull(duration: temporal.api.history.v1.IActivityTaskScheduledEventAttributes['heartbeatTimeout']) {
  const ms = duration ? tsToMs(duration) : 0;
  return ms > 0 ? ms : null;
}

/** The regular activities a workflow scheduled, from its history. */
export function scheduledActivities(events: HistoryEvent[]): ScheduledActivity[] {
  return events
    .filter((event) => event.eventType === EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED)
    .map((scheduled) => {
      const attributes = scheduled.activityTaskScheduledEventAttributes!;
      const started = events.filter(
        (event) =>
          event.eventType === EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED &&
          String(event.activityTaskStartedEventAttributes!.scheduledEventId) === String(scheduled.eventId),
      );
      const [payload] = attributes.input?.payloads ?? [];
      const summary = scheduled.userMetadata?.summary;
      const retry = attributes.retryPolicy;
      return {
        name: attributes.activityType!.name!,
        input: payload ? defaultPayloadConverter.fromPayload(payload) : null,
        summary: summary ? defaultPayloadConverter.fromPayload(summary) : undefined,
        startToCloseTimeoutMs: tsToMs(attributes.startToCloseTimeout),
        heartbeatTimeoutMs: msOrNull(attributes.heartbeatTimeout),
        retry: retry
          ? {
              initialIntervalMs: retry.initialInterval ? tsToMs(retry.initialInterval) : undefined,
              maximumIntervalMs: retry.maximumInterval ? tsToMs(retry.maximumInterval) : undefined,
              maximumAttempts: retry.maximumAttempts ?? undefined,
            }
          : null,
        attempts: started.reduce(
          (max, event) => Math.max(max, event.activityTaskStartedEventAttributes!.attempt ?? 0),
          0,
        ),
      };
    });
}
