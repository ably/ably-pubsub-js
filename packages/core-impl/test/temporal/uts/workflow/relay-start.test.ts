// Derived from uts/temporal/unit/relay_start.md in the specification repo.
//
// Adapted: the assertions on log lines (TMPR7a, TMPR8d) are omitted, because the workflow's logger writes to the
// Temporal runtime's logger, which these tests do not capture. See deviations.md.

import { expect } from 'chai';
import { defaultPayloadConverter } from '@temporalio/common';
import { temporal } from '@temporalio/proto';
import type { WorkflowHandle } from '@temporalio/client';
import { RelayTestEnv } from '../relay-workflow-harness';

const EventType = temporal.api.enums.v1.EventType;
const route = { topics: ['agent'], adapter: 'events', channel: 'chat' };

/** Waits until the workflow's fake stream has published at least one event. */
async function waitForPublish(handle: WorkflowHandle): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (((await handle.query<unknown[]>('published')) ?? []).length === 0) {
    if (Date.now() > deadline) {
      throw new Error('the workflow published nothing');
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('uts/temporal/unit/relay_start', function () {
  this.timeout(180_000);
  const env = new RelayTestEnv();

  before(async function () {
    await env.start();
  });

  after(async function () {
    await env.stop();
  });

  // UTS: temporal/unit/TMPR5/invalid-options-0
  it('TMPR5 - invalid options', async function () {
    const cases = [
      { routes: [] },
      { routes: 'chat' },
      { routes: [route, { topics: [], adapter: 'events', channel: 'c' }] },
      { routes: [{ topics: ['agent', ''], adapter: 'events', channel: 'c' }] },
      { routes: [{ topics: ['__ably'], adapter: 'events', channel: 'c' }] },
      { routes: [{ topics: ['agent'], adapter: '', channel: 'c' }] },
      { routes: [{ topics: ['agent'], adapter: 'events' }] },
      { routes: [route], checkpointBudget: 0 },
      { routes: [route], idleCheckpointMs: 1.5 },
      { routes: [route], completeTimeoutMs: -1 },
    ];
    const messages: string[] = [];
    for (const options of cases) {
      const run = await env.runWorkflow('tmpr5InvalidOptions', [options]);
      const label = JSON.stringify(options);
      expect(run.result.isApplicationFailure, label).to.equal(true);
      expect(run.result.details.code, label).to.equal(40003);
      expect(run.result.details.statusCode, label).to.equal(400);
      expect(run.result.nonRetryable, label).to.equal(true);
      expect(
        run.events.filter((event) => event.eventType === EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED),
        label,
      ).to.have.length(0);
      messages.push(run.result.details.message);
    }

    expect(messages[2]).to.contain('route 1');
  });

  // UTS: temporal/unit/TMPR6/start-child-0
  it('TMPR6 - starts the relay as a child workflow', async function () {
    const run = await env.runWorkflow('tmpr6StartChild');
    const initiated = run.events.find(
      (event) => event.eventType === EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED,
    )!.startChildWorkflowExecutionInitiatedEventAttributes!;
    const info = run.result;

    expect(initiated.workflowType!.name).to.equal('ablyRelayWorkflow');
    expect(initiated.workflowId).to.equal(`${info.workflowId}:ably:${info.firstExecutionRunId}`);
    expect(initiated.parentClosePolicy).to.equal(temporal.api.enums.v1.ParentClosePolicy.PARENT_CLOSE_POLICY_ABANDON);
    expect(defaultPayloadConverter.fromPayload(initiated.input!.payloads![0])).to.deep.equal({
      sourceWorkflowId: info.workflowId,
      sourceRunId: info.firstExecutionRunId,
      routes: [route],
      checkpoints: { checkpointBudget: 5 },
      activityOptions: { heartbeatTimeout: '10 seconds' },
    });
  });

  // UTS: temporal/unit/TMPR8/complete-succeeded-0
  it('TMPR8 - complete() publishes a completion event and returns the answer', async function () {
    const outcomes = [{ channel: 'chat', topics: ['agent'], status: 'completed', skipped: 0 }];
    const handle = await env.startWorkflow('tmpr8Complete');
    await waitForPublish(handle);
    await handle.signal('ably.relay.completed', {
      sourceRunId: handle.firstExecutionRunId,
      completedRunId: handle.firstExecutionRunId,
      routes: outcomes,
    });
    const run = await env.awaitRun(handle);

    expect(run.result.published).to.deep.equal([
      { topic: '__ably', data: { type: '__ably_completion', runId: run.result.runId } },
    ]);
    expect(run.result.result).to.deep.equal({ status: 'succeeded', routes: outcomes });
    expect(run.result.second.details.code).to.equal(40000);
    expect(run.result.second.details.statusCode).to.equal(400);
    expect(run.result.second.nonRetryable).to.equal(true);
  });

  // UTS: temporal/unit/TMPR7a/ignore-other-signals-0
  it('TMPR7a - signals for another source or run are ignored', async function () {
    const failed = [{ channel: 'chat', topics: ['agent'], status: 'failed', skipped: 0, error: { message: 'x' } }];
    const handle = await env.startWorkflow('tmpr7aIgnoreOtherSignals');
    await waitForPublish(handle);
    await handle.signal('ably.relay.completed', { sourceRunId: 'another-run', routes: [] });
    await handle.signal('ably.relay.completed', {
      sourceRunId: handle.firstExecutionRunId,
      completedRunId: 'another-run',
      routes: [],
    });
    await handle.signal('ably.relay.completed', { sourceRunId: handle.firstExecutionRunId, routes: failed });
    const run = await env.awaitRun(handle);

    expect(run.result).to.deep.equal({ status: 'failed', routes: failed });
  });

  // UTS: temporal/unit/TMPR8d/complete-timeout-0
  it('TMPR8d - complete() times out', async function () {
    const run = await env.runWorkflow('tmpr8dCompleteTimeout');

    expect(run.result).to.deep.equal({ status: 'timed-out', routes: [] });
  });
});
