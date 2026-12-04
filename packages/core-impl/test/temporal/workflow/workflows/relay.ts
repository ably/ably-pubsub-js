// Source workflows for the relay tests (see ../relay.test.ts). Each owns a Workflow Stream, starts a relay from it, and
// publishes the events it is given.

import { ApplicationFailure, condition, defineSignal, setHandler, sleep, workflowInfo } from '@temporalio/workflow';
import { WorkflowStream, type WorkflowStreamState } from '@temporalio/workflow-streams/workflow';
import type { RelayRoute } from '../../../../src/platform/temporal/src/common/relay.js';
import type { AblyRelayCompletion } from '../../../../src/platform/temporal/src/common/relay.js';
import { startAblyRelay, type AblyRelayOptions } from '../../../../src/platform/temporal/src/workflow/relay/start.js';

export { ablyRelayWorkflow } from '../../../../src/platform/temporal/src/workflow/relay/workflow.js';

export interface RelaySourceInput {
  routes: RelayRoute[];
  /** The events to publish, as `[topic, data]`, in order. */
  events: [string, unknown][];
  /** Continue as new once this many events have been published, with the rest still to publish. */
  continueAsNewAfter?: number;
  /**
   * Fail instead of completing the relay, once every event has been published and the `fail` signal has arrived. A
   * closed run's stream can't be read, so the test sends the signal once the relay has read what it checks.
   */
  fail?: boolean;
  /**
   * Call `relay.complete()` before failing, as a `finally` block would, rather than waiting for the `fail` signal or
   * for `holdMs`.
   */
  completeBeforeFailing?: boolean;
  /** Call `relay.complete()` before continuing as new, as a `finally` block that the Continue-As-New leaves through would. */
  completeBeforeContinuing?: boolean;
  /** Also call `relay.complete()` once this many events have been published, so that the last call is a second one. */
  completeAfter?: number;
  /** As `fail`, but only on the workflow's first attempt, so that its retry completes. */
  failFirstAttempt?: boolean;
  /** Return what `relay.complete()` resolved with, rather than `'done'`. */
  returnCompletion?: boolean;
  /** How long to wait, in milliseconds, after publishing every event and before completing the relay. */
  holdMs?: number;
  completeTimeoutMs?: number;
  activityOptions?: AblyRelayOptions['activityOptions'];
  checkpointBudget?: number;
  streamState?: WorkflowStreamState;
}

/** Lets a source with `fail` set fail. */
const failSignal = defineSignal('fail');

/** Publishes `input.events` and completes the relay, continuing as new or failing part way if the input says to. */
export async function relaySource(input: RelaySourceInput): Promise<string | AblyRelayCompletion> {
  let failSignalled = false;
  setHandler(failSignal, () => {
    failSignalled = true;
  });
  const stream = new WorkflowStream(input.streamState);
  const relay = await startAblyRelay(stream, {
    routes: input.routes,
    completeTimeoutMs: input.completeTimeoutMs,
    activityOptions: input.activityOptions,
    checkpointBudget: input.checkpointBudget,
  });

  const events = [...input.events];
  let published = 0;
  while (events.length > 0) {
    const [topic, data] = events.shift()!;
    stream.topic(topic).publish(data);
    published++;
    // Space the events out, so that the relay reads them across several polls.
    await sleep(10);
    if (published === input.completeAfter) {
      await relay.complete();
    }
    if (published === input.continueAsNewAfter) {
      if (input.completeBeforeContinuing) {
        await relay.complete();
      }
      await stream.continueAsNew<typeof relaySource>((streamState) => [
        { ...input, events, continueAsNewAfter: undefined, streamState },
      ]);
    }
  }

  if (input.holdMs) {
    await sleep(input.holdMs);
  }
  const failing = input.fail || (input.failFirstAttempt && workflowInfo().attempt === 1);
  if (failing && input.completeBeforeFailing) {
    await relay.complete();
  } else if (input.fail) {
    await condition(() => failSignalled);
  }
  if (input.fail) {
    throw ApplicationFailure.nonRetryable('the source failed');
  }
  if (input.failFirstAttempt && workflowInfo().attempt === 1) {
    throw ApplicationFailure.retryable('the first attempt failed');
  }
  const completion = await relay.complete();
  return input.returnCompletion ? completion : 'done';
}
