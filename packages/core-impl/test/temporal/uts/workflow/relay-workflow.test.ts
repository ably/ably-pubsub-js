// Derived from uts/temporal/unit/relay_workflow.md in the specification repo.
//
// Adapted: the assertions on the relay's log lines (TMPRW5c) are omitted, because the workflow's logger writes to the
// Temporal runtime's logger, which these tests do not capture. See deviations.md.

import { expect } from 'chai';
import { ApplicationFailure } from '@temporalio/common';
import { gated, RelayTestEnv, routeDone, routeResult, signalled } from '../relay-workflow-harness';

const routeA = { topics: ['agent'], adapter: 'events', channel: 'chat-a' };
const routeB = { topics: ['status'], adapter: 'events', channel: 'chat-b' };

function relayInput(routes: object[], activityOptions?: object) {
  return { routes, checkpoints: { checkpointBudget: 10 }, ...(activityOptions ? { activityOptions } : {}) };
}

describe('uts/temporal/unit/relay_workflow', function () {
  this.timeout(180_000);
  const env = new RelayTestEnv();

  before(async function () {
    await env.start();
  });

  after(async function () {
    await env.stop();
  });

  // UTS: temporal/unit/TMPRW1b/initial-state-0
  it('TMPRW1b - the first activity of each route', async function () {
    const source = await env.startSource();
    const run = await env.runRelay(source, relayInput([routeA]), [
      [routeResult('checkpoint', 4, 'r1', { handoff: 'h4' }), routeResult('source-closed', 6, 'r1')],
    ]);
    const calls = run.relay.calls;

    expect(calls).to.have.length(2);
    expect(calls[0].name).to.equal('ably.relay.route');
    expect(calls[0].input).to.deep.equal({
      sourceWorkflowId: source.sourceWorkflowId,
      route: routeA,
      routeIndex: 0,
      checkpoint: { offset: 0, handoff: null, runId: source.sourceRunId },
      options: { checkpointBudget: 10 },
    });
    expect(calls[1].input.checkpoint).to.deep.equal({ offset: 4, handoff: 'h4', runId: 'r1' });
    expect(run.relay.failure).to.equal(null);
    expect(run.signals).to.deep.equal([]);
  });

  // UTS: temporal/unit/TMPRW2/activity-options-0
  it('TMPRW2 - activity options', async function () {
    const defaults = await env.runRelay(await env.startSource(), relayInput([routeA]), [
      [routeResult('source-closed', 0, 'r1')],
    ]);
    const custom = await env.runRelay(
      await env.startSource(),
      relayInput([routeA], { heartbeatTimeout: '5 seconds', retry: { maximumAttempts: 3 } }),
      [[routeResult('source-closed', 0, 'r1')]],
    );

    const d = defaults.relay.scheduled[0];
    expect(d.startToCloseTimeoutMs).to.equal(3_600_000);
    expect(d.heartbeatTimeoutMs).to.equal(30_000);
    expect(d.retry).to.include({ initialIntervalMs: 1000, maximumIntervalMs: 10_000, maximumAttempts: 30 });

    const c = custom.relay.scheduled[0];
    expect(c.startToCloseTimeoutMs).to.equal(3_600_000);
    expect(c.heartbeatTimeoutMs).to.equal(5000);
    expect(c.retry).to.include({ initialIntervalMs: 1000, maximumIntervalMs: 10_000, maximumAttempts: 3 });
  });

  // UTS: temporal/unit/TMPRW5/answer-completion-0
  it('TMPRW5 - answers complete() once every route has reached it', async function () {
    const source = await env.startSource();
    const R = source.sourceRunId;
    const run = await env.runRelay(source, relayInput([routeA, routeB]), [
      [
        routeResult('checkpoint', 3, R, { skipped: 1 }),
        routeResult('completed', 5, R, { completedRunId: R, skipped: 1 }),
        gated(signalled, routeResult('completed', 7, R, { completedRunId: R })),
        gated(signalled, routeResult('source-closed', 7, R)),
      ],
      [routeResult('completed', 2, R, { completedRunId: R }), gated(signalled, routeResult('source-closed', 2, R))],
    ]);

    expect(run.signals).to.deep.equal([
      {
        sourceRunId: R,
        completedRunId: R,
        routes: [
          { channel: 'chat-a', topics: ['agent'], status: 'completed', skipped: 2 },
          { channel: 'chat-b', topics: ['status'], status: 'completed', skipped: 0 },
        ],
      },
    ]);
    expect(run.relay.failure).to.equal(null);
  });

  // UTS: temporal/unit/TMPRW5c/signal-not-delivered-0
  it('TMPRW5c - a signal that cannot be delivered', async function () {
    const source = await env.startSource();
    await env.closeSource(source.sourceWorkflowId);
    const R = source.sourceRunId;
    const run = await env.runRelay(source, relayInput([routeA]), [
      [routeResult('completed', 2, R, { completedRunId: R }), routeResult('source-closed', 2, R)],
    ]);

    expect(run.relay.failure).to.equal(null);
    expect(run.relay.calls).to.have.length(2);
  });

  // UTS: temporal/unit/TMPRW3b/route-failure-0
  it('TMPRW3b - a failed route', async function () {
    const source = await env.startSource();
    const R = source.sourceRunId;
    const run = await env.runRelay(source, relayInput([routeA, routeB]), [
      [ApplicationFailure.create({ message: 'rejected', type: 'AblyError', nonRetryable: true })],
      [
        gated(routeDone(0), routeResult('completed', 2, R, { completedRunId: R })),
        gated(signalled, routeResult('source-closed', 2, R)),
      ],
    ]);
    const outcomes = [
      {
        channel: 'chat-a',
        topics: ['agent'],
        status: 'failed',
        skipped: 0,
        error: { message: 'rejected', type: 'AblyError' },
      },
      { channel: 'chat-b', topics: ['status'], status: 'completed', skipped: 0 },
    ];

    expect(run.signals).to.deep.equal([{ sourceRunId: R, completedRunId: R, routes: outcomes }]);
    expect(run.relay.calls.filter((call) => call.input.routeIndex === 1)).to.have.length(2);
    const failure = run.relay.failure!.cause as ApplicationFailure;
    expect(failure).to.be.instanceOf(ApplicationFailure);
    expect(failure.type).to.equal('AblyRelayRouteFailed');
    expect(failure.nonRetryable).to.equal(true);
    expect(failure.message).to.contain('chat-a');
    expect(failure.message).to.contain('rejected');
    expect(failure.details![0]).to.deep.equal(outcomes);
  });

  // UTS: temporal/unit/TMPRW6a/all-routes-failed-0
  it('TMPRW6a - every route failed', async function () {
    const source = await env.startSource();
    const run = await env.runRelay(source, relayInput([routeA]), [
      [ApplicationFailure.create({ message: 'bad', type: 'AblyRelayInvalidAdapter', nonRetryable: true })],
    ]);

    expect(run.signals).to.deep.equal([
      {
        sourceRunId: source.sourceRunId,
        routes: [
          {
            channel: 'chat-a',
            topics: ['agent'],
            status: 'failed',
            skipped: 0,
            error: { message: 'bad', type: 'AblyRelayInvalidAdapter' },
          },
        ],
      },
    ]);
    expect((run.relay.failure!.cause as ApplicationFailure).type).to.equal('AblyRelayRouteFailed');
  });
});
