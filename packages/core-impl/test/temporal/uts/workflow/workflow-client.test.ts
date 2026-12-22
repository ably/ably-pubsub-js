// Derived from uts/temporal/unit/workflow_client.md in the specification repo.

import { expect } from 'chai';
import { TemporalAblyHttpClient } from '../../../../src/platform/temporal/src/workflow';
import { ablyFailure, WorkflowTestEnv } from '../workflow-harness';

const DETAILS = { code: 40160, statusCode: 401, message: 'Not permitted' };

describe('uts/temporal/unit/workflow_client', function () {
  this.timeout(180_000);
  const env = new WorkflowTestEnv();

  before(async function () {
    await env.start();
  });

  after(async function () {
    await env.stop();
  });

  // UTS: temporal/unit/TMPC1b/construct-outside-workflow-0
  it('TMPC1b - constructing the client outside a workflow', function () {
    const client = new TemporalAblyHttpClient();
    const channel = client.channels.get('chat');

    expect(client).to.be.instanceOf(TemporalAblyHttpClient);
    expect(channel.name).to.equal('chat');
  });

  // UTS: temporal/unit/TMPC2d/both-options-task-failure-0
  it('TMPC2d - activityOptions and localActivityOptions together fail the workflow task', async function () {
    const run = await env.runWorkflow('tmpc2dBothOptions');

    expect(run.taskFailure).to.not.equal(null);
    // The task failure carries the error's class only in its stack trace.
    expect(run.taskFailure!.stackTrace).to.contain('TypeError:');
    expect(run.failure).to.equal(null);
    expect(run.calls).to.have.length(0);
  });

  // UTS: temporal/unit/TMPC3a/default-activity-options-0
  it('TMPC3a - a regular activity with the default timeout', async function () {
    const run = await env.runWorkflow('tmpc3aDefaultOptions');

    expect(run.result).to.equal(1700000000000);
    expect(run.calls).to.have.length(1);
    expect(run.calls[0].name).to.equal('ably.time');
    expect(run.calls[0].isLocal).to.equal(false);
    expect(run.scheduled).to.have.length(1);
    expect(run.scheduled[0].startToCloseTimeoutMs).to.equal(30_000);
  });

  // UTS: temporal/unit/TMPC3a/activity-options-applied-1
  it('TMPC3a - activityOptions over the defaults', async function () {
    const run = await env.runWorkflow('tmpc3aActivityOptions');

    expect(run.scheduled[0].startToCloseTimeoutMs).to.equal(10_000);
    expect(run.scheduled[0].retry!.maximumAttempts).to.equal(3);
  });

  // UTS: temporal/unit/TMPC3b/local-activity-options-0
  it('TMPC3b - local activities', async function () {
    const run = await env.runWorkflow('tmpc3bLocalActivities');

    expect(run.calls).to.have.length(1);
    expect(run.calls[0].name).to.equal('ably.channel.publish');
    expect(run.calls[0].isLocal).to.equal(true);
    expect(run.calls[0].startToCloseTimeoutMs).to.equal(30_000);
    expect(run.scheduled).to.have.length(0);
  });

  // UTS: temporal/unit/TMPC4/summaries-0
  it('TMPC4 - activity summaries', async function () {
    const run = await env.runWorkflow('tmpc4Summaries', [], {
      'ably.channel.history': (input) =>
        input.params?.page === '2' ? { items: [], links: {} } : { items: [], links: { next: { page: '2' } } },
    });

    expect(run.scheduled.map((activity) => activity.summary)).to.deep.equal([
      'publish chat:123',
      'presence.get chat:123',
      'history chat:123',
      'history chat:123 (next page)',
      'time',
      'request POST /keys',
      'batchPublish (2 channels)',
      'batchPresence (1 channel)',
      'push.admin.deviceRegistrations.save',
    ]);
  });

  // UTS: temporal/unit/TMPC3c/summary-overrides-options-0
  it('TMPC3c - a summary in the options is overridden', async function () {
    const run = await env.runWorkflow('tmpc3cSummaryOverride');

    expect(run.scheduled[0].summary).to.equal('status chat');
  });

  // UTS: temporal/unit/TMPC3d/activity-failure-0
  it('TMPC3d - a failed activity rejects with an activity failure', async function () {
    const run = await env.runWorkflow('tmpc3dActivityFailure', [], {
      'ably.channel.publish': () => ablyFailure(DETAILS, true),
    });

    expect(run.result.isActivityFailure).to.equal(true);
    expect(run.result.activityType).to.equal('ably.channel.publish');
    expect(run.result.details).to.deep.equal(DETAILS);
    expect(run.calls).to.have.length(1);
  });

  // UTS: temporal/unit/TMPC5/time-0
  it('TMPC5 - time()', async function () {
    const run = await env.runWorkflow('tmpc5Time');

    expect(run.result).to.equal(1700000000000);
    expect(run.calls[0].input).to.equal(null);
  });

  // UTS: temporal/unit/TMPC6a/invalid-method-path-0
  it('TMPC6a - request() with an invalid method or path', async function () {
    const run = await env.runWorkflow('tmpc6aInvalidMethodPath');

    for (const error of run.result) {
      expect(error.isApplicationFailure).to.equal(true);
      expect(error.type).to.equal('AblyError');
      expect(error.nonRetryable).to.equal(true);
      expect(error.details.code).to.equal(40003);
      expect(error.details.statusCode).to.equal(400);
      expect(error.details.href).to.equal('https://help.ably.io/error/40003');
      expect(error.details.remediation).to.be.a('string');
    }
    expect(run.result[0].details.message).to.contain('method');
    expect(run.result[1].details.message).to.contain('path');
    expect(run.calls).to.have.length(0);
  });

  // UTS: temporal/unit/TMPC6b/request-input-0
  it('TMPC6b - request() input and result', async function () {
    const run = await env.runWorkflow('tmpc6bRequest', [], {
      'ably.request': () => ({
        items: [{ n: 1 }],
        links: {},
        statusCode: 201,
        success: true,
        headers: { 'content-type': 'application/json' },
      }),
    });

    expect(run.calls[0].name).to.equal('ably.request');
    expect(run.calls[0].input).to.deep.equal({
      method: 'post',
      path: '/things',
      version: 3,
      params: { q: '1' },
      body: { a: 1 },
      headers: { 'X-Custom': 'y' },
    });
    expect(run.result).to.deep.equal({
      items: [{ n: 1 }],
      statusCode: 201,
      success: true,
      errorCode: null,
      errorMessage: null,
      headers: { 'content-type': 'application/json' },
    });
  });

  // UTS: temporal/unit/TMPC7/batch-publish-input-0
  it('TMPC7 - batchPublish() input', async function () {
    const run = await env.runWorkflow('tmpc7BatchPublish');

    expect(run.calls[0].input).to.deep.equal({ specs: { channels: ['a'], messages: [{ name: 'x' }] } });
    expect(run.calls[1].input).to.deep.equal({ specs: [{ channels: ['a'], messages: [{ name: 'x' }] }] });
    expect(run.result[0]).to.deep.equal({ successCount: 0, failureCount: 0, results: [] });
    expect(run.result[1]).to.deep.equal([{ successCount: 0, failureCount: 0, results: [] }]);
  });

  // UTS: temporal/unit/TMPC8a/invalid-channels-0
  it('TMPC8a - batchPresence() with invalid channels', async function () {
    const run = await env.runWorkflow('tmpc8aInvalidChannels');

    for (const error of run.result) {
      expect(error.type).to.equal('AblyError');
      expect(error.details.code).to.equal(40003);
    }
    expect(run.calls).to.have.length(0);
  });

  // UTS: temporal/unit/TMPC8b/batch-presence-decoded-0
  it('TMPC8b - batchPresence() input and decoded result', async function () {
    const run = await env.runWorkflow('tmpc8bBatchPresence', [], {
      'ably.batchPresence': () => [
        {
          successCount: 1,
          failureCount: 0,
          results: [{ channel: 'a', presence: [{ clientId: 'c1', data: 'AQID', encoding: 'base64' }] }],
        },
      ],
    });

    expect(run.calls[0].input).to.deep.equal({ channels: ['a'] });
    expect(run.result).to.deep.equal({ data: { $bytes: [1, 2, 3] }, encoding: null });
  });
});
