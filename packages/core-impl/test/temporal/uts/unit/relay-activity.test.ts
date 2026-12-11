// Derived from uts/temporal/unit/relay_activity.md in the specification repo.

import { expect } from 'chai';
import * as Ably from '@ably/pubsub-core';
import { CancelledFailure } from '@temporalio/common';
import { createRelayActivities } from '../../../../src/platform/temporal/src/worker/relay/activity';
import {
  unsupportedRelayEvent,
  type RelayAdapterFactory,
} from '../../../../src/platform/temporal/src/worker/relay/adapter';
import { failureOf, pollUntil, startActivity, type ActivityInfo } from '../activity-harness';
import { FakePool, FakeSource, RecordingAdapterLog, recordingAdapter, sourceRun } from '../relay-harness';

const route = { topics: ['agent'], adapter: 'events', channel: 'chat' };

function input(
  checkpoint = { offset: 0, handoff: null as unknown, runId: 'run-1' },
  options: object = {},
  routeOverride: object = route,
) {
  return { sourceWorkflowId: 'wf', route: routeOverride, routeIndex: 0, checkpoint, options };
}

/** A source run with route events at the given offsets, with data `e<offset>`. */
function runWith(
  runId: string,
  offsets: number[],
  options: { open?: boolean; next?: { runId: string; freshStream: boolean } | null } = {},
) {
  return sourceRun(
    runId,
    offsets.map((offset) => ({ topic: 'agent', offset, data: `e${offset}` })),
    options,
  );
}

const INFO: ActivityInfo = { startToCloseTimeoutMs: 3_600_000 };

describe('uts/temporal/unit/relay_activity', function () {
  let pool: FakePool;
  let log: RecordingAdapterLog;
  let adapters: Record<string, RelayAdapterFactory>;
  let source: FakeSource;

  function relay(activityInput: object, info: ActivityInfo = INFO) {
    const activities = createRelayActivities(pool.asPool, adapters, () => source.source);
    return startActivity(activities['ably.relay.route'], activityInput, info);
  }

  beforeEach(function () {
    pool = new FakePool();
    log = new RecordingAdapterLog();
    adapters = { events: recordingAdapter(log) };
    source = new FakeSource();
  });

  // UTS: temporal/unit/TMPRA3a/unknown-adapter-0
  it('TMPRA3a - unknown adapter', async function () {
    source.add(runWith('run-1', [0]));
    const failure = await failureOf(relay(input(undefined, {}, { ...route, adapter: 'missing' })).result);

    expect(failure.type).to.equal('AblyRelayUnknownAdapter');
    expect(failure.nonRetryable).to.equal(true);
    expect(failure.message).to.contain('missing');
    expect(failure.message).to.contain('events');
    expect(source.subscriptions).to.deep.equal([]);
  });

  // UTS: temporal/unit/TMPRA3c/invalid-adapter-0
  it('TMPRA3c - invalid adapter', async function () {
    const fn = () => undefined;
    for (const returned of [null, { write: fn, flush: fn }, { write: fn, flush: fn, close: fn, abort: 'no' }]) {
      adapters.bad = () => returned as never;
      source = new FakeSource();
      source.add(runWith('run-1', [0]));
      const failure = await failureOf(relay(input(undefined, {}, { ...route, adapter: 'bad' })).result);
      expect(failure.type).to.equal('AblyRelayInvalidAdapter');
      expect(failure.nonRetryable).to.equal(true);
    }
    expect(pool.channels.get('chat')!.released).to.equal(3);
  });

  // UTS: temporal/unit/TMPRA4/relay-to-completion-0
  it('TMPRA4 - relays route events and returns at a completion event', async function () {
    source.add(
      sourceRun('run-2', [
        { topic: 'agent', offset: 5, data: { text: 'a' } },
        { topic: '__ably', offset: 6, data: { type: '__ably_wake' } },
        { topic: 'agent', offset: 7, data: 'b' },
        { topic: '__ably', offset: 8, data: { type: '__ably_completion', runId: 'run-2' } },
        { topic: 'agent', offset: 9, data: 'after' },
      ]),
    );

    const result = await relay(input({ offset: 5, handoff: 'h0', runId: 'run-2' })).result;

    expect(source.subscriptions).to.deep.equal([{ runId: 'run-2', topics: ['agent', '__ably'], fromOffset: 5 }]);
    expect(log.created).to.deep.equal([{ channel: 'chat', handoff: 'h0' }]);
    expect(log.calls).to.deep.equal(['write:5', 'write:7', 'close']);
    expect(log.written[0]).to.deep.equal({ topic: 'agent', offset: 5, data: { text: 'a' } });
    expect(result).to.deep.equal({
      status: 'completed',
      offset: 9,
      handoff: 'h1',
      runId: 'run-2',
      skipped: 0,
      completedRunId: 'run-2',
    });
    expect(pool.channels.get('chat')!.released).to.equal(1);
  });

  // UTS: temporal/unit/TMPRA5a/skip-unsupported-0
  it('TMPRA5a - unsupported events are skipped', async function () {
    adapters.events = recordingAdapter(log, {
      onWrite: (event) => {
        if (event.offset === 1) {
          throw unsupportedRelayEvent('secret reason');
        }
      },
    });
    source.add(runWith('run-1', [0, 1, 2], { open: true }));

    const run = relay(input(undefined, { checkpointBudget: 2 }));
    const result = await run.result;

    expect(result.status).to.equal('checkpoint');
    expect(result.offset).to.equal(3);
    expect(result.skipped).to.equal(1);
    expect(log.calls).to.deep.equal(['write:0', 'write:1', 'write:2', 'flush']);
    const warning = run.observations.log.find((line) => line.level === 'WARN')!;
    expect(warning.meta).to.include({ route: 0, adapter: 'events', topic: 'agent', offset: 1 });
    expect(JSON.stringify(warning)).to.not.contain('secret reason');
  });

  // UTS: temporal/unit/TMPRA5b/async-write-0
  it('TMPRA5b - write must not return a future', async function () {
    adapters.events = () => ({
      write: () => Promise.resolve() as never,
      flush: async () => ({ handoff: null }),
      close: async () => ({ handoff: null }),
    });
    source.add(runWith('run-1', [0]));

    const failure = await failureOf(relay(input()).result);

    expect(failure.type).to.equal('AblyRelayInvalidAdapter');
    expect(failure.nonRetryable).to.equal(true);
  });

  // UTS: temporal/unit/TMPRA5c/write-error-0
  it('TMPRA5c - a write error fails the attempt and aborts the adapter', async function () {
    adapters.events = recordingAdapter(log, {
      withAbort: true,
      onWrite: () => {
        throw new Ably.ErrorInfo('chat is rejected', 40160, 401);
      },
    });
    source.add(runWith('run-1', [0]));

    const run = relay(input());
    const failure = await failureOf(run.result);

    expect(failure.type).to.equal('AblyError');
    expect(failure.nonRetryable).to.equal(true);
    expect(log.calls).to.deep.equal(['write:0', 'abort']);
    expect(pool.channels.get('chat')!.released).to.equal(1);
    // TMPRA11 governs the integration's own lines, which start with `Ably: `. Temporal's own failure line carries the
    // error's message.
    for (const line of run.observations.log.filter((entry) => entry.message.startsWith('Ably: '))) {
      expect(line.message + JSON.stringify(line.meta)).to.not.contain('chat');
    }
  });

  // UTS: temporal/unit/TMPRA8a/abort-throws-0
  it('TMPRA8a - an abort that throws is logged', async function () {
    adapters.events = () => ({
      write: () => {
        throw new Error('write failed');
      },
      flush: async () => ({ handoff: null }),
      close: async () => ({ handoff: null }),
      abort: () => {
        throw new TypeError('abort failed');
      },
    });
    source.add(runWith('run-1', [0]));

    const run = relay(input());
    const failure = await failureOf(run.result);

    expect(failure.message).to.contain('write failed');
    const warning = run.observations.log.find((line) => line.level === 'WARN')!;
    expect(warning.meta.errorType).to.equal('TypeError');
  });

  // UTS: temporal/unit/TMPRA6a/budget-checkpoint-0
  it('TMPRA6a - checkpoint at the budget', async function () {
    source.add(runWith('run-1', [0, 1, 2, 3], { open: true }));

    const result = await relay(input(undefined, { checkpointBudget: 3 })).result;

    expect(log.calls).to.deep.equal(['write:0', 'write:1', 'write:2', 'flush']);
    expect(result).to.deep.equal({ status: 'checkpoint', offset: 3, handoff: 'h1', runId: 'run-1', skipped: 0 });
  });

  // UTS: temporal/unit/TMPRA6b/idle-checkpoint-0
  it('TMPRA6b - checkpoint when the route goes idle', async function () {
    // Real time, scaled down: an idle limit of 200 ms.
    source.add(runWith('run-1', [], { open: true }));

    let settled = false;
    const run = relay(input(undefined, { idleCheckpointMs: 200 }));
    run.result.finally(() => (settled = true)).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(settled, 'no idle checkpoint before the first event').to.equal(false);
    const appendedAt = Date.now();
    source.append('run-1', { topic: 'agent', offset: 0, data: 'e0' });
    const result = await run.result;
    const elapsed = Date.now() - appendedAt;

    expect(elapsed).to.be.at.least(180);
    expect(result).to.deep.equal({ status: 'checkpoint', offset: 1, handoff: 'h1', runId: 'run-1', skipped: 0 });
    expect(source.wakes).to.deep.equal(['run-1']);
  });

  // UTS: temporal/unit/TMPRA6c/deadline-checkpoint-0
  it("TMPRA6c - checkpoint before the attempt's deadline", async function () {
    // Real time, scaled down: a 2 s timeout has a margin of min(10 s, 400 ms), so the deadline is 1600 ms after
    // the start.
    source.add(runWith('run-1', [0], { open: true }));

    const startedAt = Date.now();
    const result = await relay(input(undefined, { idleCheckpointMs: 3_600_000 }), { startToCloseTimeoutMs: 2000 })
      .result;
    const elapsed = Date.now() - startedAt;

    expect(elapsed).to.be.within(1500, 1950);
    expect(result.status).to.equal('checkpoint');
    expect(result.offset).to.equal(1);
    expect(log.calls).to.deep.equal(['write:0', 'flush']);
  });

  // UTS: temporal/unit/TMPRA7a/continue-as-new-0
  it('TMPRA7a - follows Continue-As-New', async function () {
    source.add(runWith('run-1', [0, 1], { next: { runId: 'run-2', freshStream: false } }));
    source.add(
      sourceRun('run-2', [
        { topic: 'agent', offset: 2, data: 'e2' },
        { topic: '__ably', offset: 3, data: { type: '__ably_completion', runId: 'run-2' } },
      ]),
    );

    const result = await relay(input()).result;

    expect(source.subscriptions).to.deep.equal([
      { runId: 'run-1', topics: ['agent', '__ably'], fromOffset: 0 },
      { runId: 'run-2', topics: ['agent', '__ably'], fromOffset: 2 },
    ]);
    expect(log.created).to.have.length(1);
    expect(log.calls).to.deep.equal(['write:0', 'write:1', 'write:2', 'close']);
    expect(result.status).to.equal('completed');
    expect(result.runId).to.equal('run-2');
    expect(result.completedRunId).to.equal('run-2');
  });

  // UTS: temporal/unit/TMPRA7b/retried-run-0
  it('TMPRA7b - a retried run starts a fresh stream', async function () {
    source.add(runWith('run-1', [0, 1], { next: { runId: 'run-2', freshStream: true } }));

    const result = await relay(input()).result;

    expect(log.calls).to.deep.equal(['write:0', 'write:1', 'close']);
    expect(result).to.deep.equal({ status: 'checkpoint', offset: 0, handoff: null, runId: 'run-2', skipped: 0 });
  });

  // UTS: temporal/unit/TMPRA7c/source-closed-0
  it('TMPRA7c - the source closes', async function () {
    source.add(runWith('run-1', [0]));

    const result = await relay(input()).result;

    expect(log.calls).to.deep.equal(['write:0', 'close']);
    expect(result).to.deep.equal({ status: 'source-closed', offset: 1, handoff: 'h1', runId: 'run-1', skipped: 0 });
  });

  // UTS: temporal/unit/TMPRA8b/cancellation-0
  it('TMPRA8b - cancellation', async function () {
    source.add(runWith('run-1', [0], { open: true }));
    adapters.events = recordingAdapter(log, { withAbort: true });

    const run = relay(input());
    await pollUntil(() => log.calls.length === 1);
    run.observations.cancel('CANCELLED');
    const failure = await failureOf(run.result);

    expect(failure).to.be.instanceOf(CancelledFailure);
    expect(log.calls).to.deep.equal(['write:0', 'abort']);
    expect(source.wakes).to.deep.equal(['run-1']);
    expect(pool.channels.get('chat')!.released).to.equal(1);
    expect(pool.opened).to.equal(0);
    expect(pool.closed).to.equal(0);
  });

  // UTS: temporal/unit/TMPRA8d/cancel-during-flush-0
  it('TMPRA8d - cancellation ends a wait for flush', async function () {
    let flushCalled = false;
    adapters.events = () => ({
      write: () => undefined,
      flush: () => {
        flushCalled = true;
        return new Promise(() => undefined);
      },
      close: async () => ({ handoff: null }),
      abort: () => undefined,
    });
    source.add(runWith('run-1', [0], { open: true }));

    const run = relay(input(undefined, { checkpointBudget: 1 }));
    await pollUntil(() => flushCalled);
    run.observations.cancel('CANCELLED');
    const failure = await failureOf(run.result);

    expect(failure).to.be.instanceOf(CancelledFailure);
  });
});
