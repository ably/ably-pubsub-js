/**
 * The activity harness of the Temporal UTS (uts/temporal/helpers/activity_harness.md in the specification repo): runs
 * an activity in a mock activity context whose info the test controls, and records its heartbeats and log lines.
 */

import type { Info } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import { CapturingLogger, type LogEntry } from '../unit/worker-helpers';

/** The fields of the activity's `Info` that the UTS sets. Unset fields take the UTS defaults. */
export interface ActivityInfo {
  attempt?: number;
  isLocal?: boolean;
  heartbeatTimeoutMs?: number;
  startToCloseTimeoutMs?: number;
  scheduleToCloseTimeoutMs?: number;
  scheduledTimestampMs?: number;
}

/** What the test observes of an activity run in the harness. */
export interface Observations {
  /** The time of each heartbeat the activity sent. */
  heartbeats: number[];
  /** Each line logged through the activity context's logger. */
  log: LogEntry[];
  /** Cancels the activity, as Temporal does. */
  cancel(reason?: 'CANCELLED' | 'TIMED_OUT'): void;
  env: MockActivityEnvironment;
}

/** A started activity run: its result, after the JSON round trip, and what the test observes of it. */
export interface ActivityRun<R = any> {
  result: Promise<R>;
  observations: Observations;
}

function infoOf(info: ActivityInfo): Partial<Info> {
  return {
    activityId: '1',
    activityType: 'uts',
    attempt: info.attempt ?? 1,
    isLocal: info.isLocal ?? false,
    heartbeatTimeoutMs: info.heartbeatTimeoutMs,
    startToCloseTimeoutMs: info.startToCloseTimeoutMs ?? 30_000,
    scheduleToCloseTimeoutMs: info.scheduleToCloseTimeoutMs ?? 0,
    scheduledTimestampMs: info.scheduledTimestampMs ?? Date.now(),
    currentAttemptScheduledTimestampMs: Date.now(),
    workflowExecution: { workflowId: 'wf', runId: 'run' },
  };
}

/**
 * Starts `activity` with `input` in an activity context with `info`, as a worker would. The input and the result
 * pass through a JSON round trip, as the default payload converter does.
 */
export function startActivity<R = any>(
  activity: (input: any) => Promise<R>,
  input: unknown,
  info: ActivityInfo = {},
): ActivityRun<R> {
  const logger = new CapturingLogger();
  const env = new MockActivityEnvironment(infoOf(info), { logger });
  const heartbeats: number[] = [];
  env.on('heartbeat', () => heartbeats.push(Date.now()));
  const wireInput = input === undefined ? undefined : JSON.parse(JSON.stringify(input));
  const result = env
    .run(activity as (...args: unknown[]) => Promise<R>, wireInput)
    .then((value) => (value === undefined ? value : JSON.parse(JSON.stringify(value))));
  return {
    result,
    observations: { heartbeats, log: logger.entries, cancel: (reason = 'CANCELLED') => env.cancel(reason), env },
  };
}

/** Runs `activity` to completion, and returns its result and observations. Rejects as the activity does. */
export async function runActivity<R = any>(
  activity: (input: any) => Promise<R>,
  input: unknown,
  info: ActivityInfo = {},
): Promise<{ result: R; observations: Observations }> {
  const run = startActivity(activity, input, info);
  return { result: await run.result, observations: run.observations };
}

/** The error that `promise` rejects with. Throws if it resolves. */
export async function failureOf(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected a failure, but the call succeeded');
}

/** Waits until `condition` holds, for at most `timeoutMs`. */
export async function pollUntil(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for the condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
