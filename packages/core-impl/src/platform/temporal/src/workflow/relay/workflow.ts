// A worker that upgrades this package replays running relays on the new code, and a relay runs as long as its source.
// Change the commands ablyRelayWorkflow makes (its activities, the signal to the source, Continue-As-New and how it
// ends) only behind patched(), so that running relays still replay. Keep its input, including the state it carries
// across Continue-As-New, and the completion signal readable by both the old and the new code: a relay can continue as
// new onto a worker of another release, and signal a source running on one. relay-replay.test.ts in
// packages/core-impl/test/temporal/workflow/ replays histories recorded by earlier releases to check this.

import {
  ActivityFailure,
  ApplicationFailure,
  continueAsNew,
  defineSignal,
  getExternalWorkflowHandle,
  isCancellation,
  log,
  proxyActivities,
  workflowInfo,
  type ActivityOptions,
} from '@temporalio/workflow';
import { RELAY_ACTIVITY_NAME } from '../../common/relay.js';
import type {
  RelayActivities,
  RelayCheckpoint,
  RelayCheckpointOptions,
  RelayRoute,
  RelayRouteOutcome,
} from '../../common/relay.js';

/** What the relay tells the source workflow in answer to `relay.complete()`. */
export interface RelayCompletedSignal {
  /** The first run ID of the source's chain, so that a later workflow with the same ID ignores the signal. */
  sourceRunId: string;
  /**
   * The run whose `relay.complete()` call the signal answers. Absent when every route has failed, which answers the
   * call of whichever run receives the signal, since the relay has stopped.
   */
  completedRunId?: string;
  /** How each route stands, in the order of the relay's routes. */
  routes: RelayRouteOutcome[];
}

/**
 * The signal that the relay sends to the source workflow once every route has either relayed the event of a
 * `relay.complete()` call or failed. `relay.complete()` waits for it.
 */
export const relayCompletedSignal = defineSignal<[RelayCompletedSignal]>('ably.relay.completed');

/** The state of one route, which the relay carries across its own Continue-As-New. */
export interface RelayRouteState extends RelayCheckpoint {
  /** `source-closed` once the source has closed with no run to follow, and `failed` once the route's activity has. */
  status: 'running' | 'source-closed' | 'failed';
  /** The latest run whose `relay.complete()` event the route has relayed. */
  completedRunId?: string;
  /** The route events skipped so far because the adapter rejected them as unsupported. */
  skipped?: number;
  /** Why the route failed, when it did. */
  error?: { message: string; type?: string };
}

/** Input for {@link ablyRelayWorkflow}. `startAblyRelay()` builds it, so most applications never construct it. */
export interface AblyRelayWorkflowInput {
  /** The ID of the workflow whose Workflow Stream the relay reads. */
  sourceWorkflowId: string;
  /**
   * The first run ID of the source's workflow chain. The relay passes it in its completion signal, so that a later
   * workflow with the same ID ignores the signal.
   */
  sourceRunId: string;
  routes: RelayRoute[];
  checkpoints?: RelayCheckpointOptions;
  /**
   * Options for the relay activities, applied over {@link DEFAULT_RELAY_ACTIVITY_OPTIONS}. The fields of `retry` are
   * applied over the default policy one by one.
   */
  activityOptions?: ActivityOptions;
  /** The state of each route, in the order of `routes`. Absent when the relay starts, and set by its Continue-As-New. */
  state?: RelayRouteState[];
  /** The latest run whose `relay.complete()` call the relay has answered. Set by its Continue-As-New. */
  answered?: string;
}

/**
 * The options the relay activities run with by default.
 *
 * - A long `startToCloseTimeout`. The activity checkpoints shortly before this deadline. An activity whose route
 *   publishes nothing returns only then, so it also bounds how long the relay's Continue-As-New waits for it.
 * - A short `heartbeatTimeout`, so that Temporal notices a lost worker quickly, and the activity learns quickly that it
 *   has been cancelled.
 * - A retry policy of 30 attempts, at most 10 seconds apart, which is about 4 and a half minutes of failures in a row.
 *   A route resumes from its last checkpoint if the cause of a failure, such as a lost connection, passes in that
 *   time. A relay mostly carries live output, which is of little use late, so after that the route fails rather than
 *   retrying without end. A failed route is reported to the source, and doesn't hold up the relay's Continue-As-New.
 *   Errors that a retry cannot fix fail the activity non-retryably, at once.
 */
export const DEFAULT_RELAY_ACTIVITY_OPTIONS: ActivityOptions = {
  startToCloseTimeout: '1 hour',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '10 seconds', maximumAttempts: 30 },
};

/**
 * The relay workflow, started by `startAblyRelay()` as a child of the source workflow. It runs one chain of relay
 * activities for each route, concurrently, each from its route's last checkpoint, until the source workflow has closed
 * or every route has failed.
 *
 * Register it with your other workflows by re-exporting it from your workflows module:
 *
 * ```ts
 * export { ablyRelayWorkflow } from '@ably/pubsub-server/temporal/workflow';
 * ```
 *
 * Each route follows the source through its retries and Continue-As-New, and ends when it finds that the source has
 * closed with no run to follow, or when it fails. A route that fails, because its activity failed without being
 * retried, stops on its own: the other routes carry on.
 *
 * `relay.complete()` does not end the relay. Once every route has either relayed the event of a `relay.complete()`
 * call or failed, the relay signals the run that made the call with each route's outcome, and carries on. So the
 * source can call `relay.complete()` in a run that fails and is retried, and the relay still relays the retry. If
 * every route has failed, the relay signals the source's latest run instead, which answers that run's call.
 *
 * Once no route is running, the relay ends. If any route failed, it ends as failed, so that it shows as failed in
 * Temporal and can be reset once the cause is fixed.
 *
 * When Temporal suggests Continue-As-New, it waits for every activity that started before the suggestion to return,
 * then continues as new with every route's state. Until then, routes whose activities return keep relaying, so a
 * route that publishes nothing, whose activity returns only at its deadline, does not hold up the others.
 */
export async function ablyRelayWorkflow(input: AblyRelayWorkflowInput): Promise<void> {
  const { sourceWorkflowId, routes } = input;
  const state: RelayRouteState[] =
    input.state ??
    routes.map(
      () => ({ status: 'running', offset: 0, handoff: null, runId: input.sourceRunId }) satisfies RelayRouteState,
    );
  // The fields of `retry` are applied over the default policy one by one, so that setting one keeps the others.
  const activities = proxyActivities<RelayActivities>({
    ...DEFAULT_RELAY_ACTIVITY_OPTIONS,
    ...input.activityOptions,
    retry: { ...DEFAULT_RELAY_ACTIVITY_OPTIONS.retry, ...input.activityOptions?.retry },
  });

  let answered = input.answered;
  /**
   * Answers a run's `relay.complete()` call once every route has either relayed its event or failed, if the relay
   * hasn't answered it yet. A run calls `relay.complete()` once, so the run identifies the call.
   */
  const answerCompletion = async (): Promise<void> => {
    const relaying = state.filter((route) => route.status !== 'failed');
    const runId = relaying[0]?.completedRunId;
    // A route with no completed run, or with an earlier one, is still to reach the call that the others have.
    // A route that found the source closed means there's no source left to tell.
    if (
      runId === undefined ||
      runId === answered ||
      relaying.some((route) => route.completedRunId !== runId || route.status === 'source-closed')
    ) {
      return;
    }
    // Set before the signal is sent, so that another route's activity returning meanwhile doesn't send it again.
    answered = runId;
    await signalSource(sourceWorkflowId, runId, {
      sourceRunId: input.sourceRunId,
      completedRunId: runId,
      routes: outcomesOf(routes, state),
    });
  };

  // Activities are numbered as they start. Once Temporal suggests Continue-As-New, `suggestedAt` is the number of the
  // next one, and a route stops starting activities once none numbered below it is still running.
  let started = 0;
  let suggestedAt: number | undefined;
  const running = new Set<number>();
  const readyToContinue = (): boolean => {
    if (!workflowInfo().continueAsNewSuggested) {
      return false;
    }
    suggestedAt ??= started;
    return ![...running].some((activity) => activity < suggestedAt!);
  };

  await Promise.all(
    routes.map(async (route, index) => {
      while (state[index].status === 'running' && !readyToContinue()) {
        const activity = started++;
        running.add(activity);
        try {
          const result = await activities[RELAY_ACTIVITY_NAME]({
            sourceWorkflowId,
            route,
            routeIndex: index,
            checkpoint: { offset: state[index].offset, handoff: state[index].handoff, runId: state[index].runId },
            options: input.checkpoints,
          });
          state[index] = {
            status: result.status === 'source-closed' ? 'source-closed' : 'running',
            offset: result.offset,
            handoff: result.handoff,
            runId: result.runId,
            skipped: (state[index].skipped ?? 0) + result.skipped,
            ...((result.completedRunId ?? state[index].completedRunId)
              ? { completedRunId: result.completedRunId ?? state[index].completedRunId }
              : {}),
          };
        } catch (err) {
          // A route whose activity fails without being retried stops, and the other routes carry on. The failure is
          // reported to the source, and fails the relay once every route has finished.
          if (isCancellation(err) || !(err instanceof ActivityFailure)) {
            throw err;
          }
          const error = failureOf(err);
          state[index] = { ...state[index], status: 'failed', error };
          log.warn('Ably: a relay route failed, so the relay has stopped relaying it', {
            route: index,
            errorType: error.type,
          });
        } finally {
          running.delete(activity);
        }
        // Either a route has passed a relay.complete() call, or it has failed and no longer holds up the answer.
        await answerCompletion();
      }
    }),
  );

  if (state.some((route) => route.status === 'running')) {
    await continueAsNew<typeof ablyRelayWorkflow>({ ...input, state, ...(answered ? { answered } : {}) });
  }
  const outcomes = outcomesOf(routes, state);
  if (state.every((route) => route.status === 'failed')) {
    // No run is known to be current, so the signal goes to the latest run, which ignores it unless it belongs to this
    // source's chain. It answers that run's relay.complete() call, since no route is left to relay.
    await signalSource(sourceWorkflowId, undefined, { sourceRunId: input.sourceRunId, routes: outcomes });
  }
  const failed = outcomes.filter((route) => route.status === 'failed');
  if (failed.length > 0) {
    throw ApplicationFailure.create({
      type: 'AblyRelayRouteFailed',
      nonRetryable: true,
      message: `Ably: ${failed.length} of ${outcomes.length} relay routes failed. ${failed
        .map((route) => `Channel ${route.channel}: ${route.error?.message}`)
        .join(' ')}`,
      details: [outcomes],
    });
  }
}

/** How each route stands, as `relay.complete()` reports it. */
function outcomesOf(routes: RelayRoute[], state: RelayRouteState[]): RelayRouteOutcome[] {
  return routes.map((route, index) => ({
    channel: route.channel,
    topics: route.topics,
    status: state[index].status === 'failed' ? 'failed' : 'completed',
    skipped: state[index].skipped ?? 0,
    ...(state[index].error ? { error: state[index].error } : {}),
  }));
}

/** The message and type of the error that a relay activity failed with. */
function failureOf(err: ActivityFailure): { message: string; type?: string } {
  const cause = err.cause;
  if (cause instanceof ApplicationFailure) {
    return { message: cause.message, ...(cause.type ? { type: cause.type } : {}) };
  }
  return { message: (cause ?? err).message };
}

/**
 * Tells the source workflow how each route stands. The run may have closed already, for example because
 * `relay.complete()` timed out, so a failure to signal it is logged rather than failing the relay.
 */
async function signalSource(
  sourceWorkflowId: string,
  runId: string | undefined,
  signal: RelayCompletedSignal,
): Promise<void> {
  try {
    await getExternalWorkflowHandle(sourceWorkflowId, runId).signal(relayCompletedSignal, signal);
  } catch (err) {
    if (isCancellation(err)) {
      throw err;
    }
    log.warn('Ably: the relay could not tell the source workflow how its routes ended', {
      sourceWorkflowId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
