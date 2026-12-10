// Derived from uts/temporal/unit/workflow_object_push.md in the specification repo.

import { expect } from 'chai';
import { WorkflowTestEnv } from '../workflow-harness';

describe('uts/temporal/unit/workflow_object_push', function () {
  this.timeout(180_000);
  const env = new WorkflowTestEnv();

  before(async function () {
    await env.start();
  });

  after(async function () {
    await env.stop();
  });

  // UTS: temporal/unit/TMPO2/object-get-input-0
  it('TMPO2 - object.get() input', async function () {
    const run = await env.runWorkflow('tmpo2ObjectGet');

    expect(run.calls[0].name).to.equal('ably.channel.object.get');
    expect(run.calls[0].input).to.deep.equal({ channel: 'chat' });
    expect(run.calls[1].input).to.deep.equal({ channel: 'chat', params: { objectId: 'map:1', path: 'a.b' } });
    expect(run.result).to.deep.equal([{}, {}]);
  });

  // UTS: temporal/unit/TMPO3d/single-or-array-0
  it('TMPO3d - object.publish() keeps the form of op', async function () {
    const run = await env.runWorkflow('tmpo3dSingleOrArray');

    expect(run.calls[0].input).to.deep.equal({
      channel: 'chat',
      operations: { objectId: 'counter:1', counterInc: { number: 1 } },
    });
    expect(run.calls[1].input.operations).to.deep.equal([{ objectId: 'counter:1', counterInc: { number: 1 } }]);
    expect(run.result).to.deep.equal({ messageId: 'm1', channel: 'chat', objectIds: [] });
  });

  // UTS: temporal/unit/TMPO3b/invalid-operation-0
  it('TMPO3b - object.publish() with an invalid operation', async function () {
    const run = await env.runWorkflow('tmpo3bInvalidOperation');

    for (const error of run.result) {
      expect(error.type).to.equal('AblyError');
      expect(error.details.code).to.equal(40003);
    }
    expect(run.result[1].details.message).to.contain('operations[1]');
    expect(run.calls).to.have.length(0);
  });

  // UTS: temporal/unit/TMPH1/push-admin-inputs-0
  it('TMPH1 - push admin activities and inputs', async function () {
    const run = await env.runWorkflow('tmph1PushAdmin');

    expect(run.calls.map((call) => [call.name, call.input])).to.deep.equal([
      ['ably.push.admin.publish', { recipient: { clientId: 'c1' }, payload: { notification: { title: 'Hi' } } }],
      ['ably.push.admin.deviceRegistrations.save', { argument: { id: 'd1', platform: 'ios' } }],
      ['ably.push.admin.deviceRegistrations.get', { argument: 'd1' }],
      ['ably.push.admin.deviceRegistrations.get', { argument: 'd1' }],
      ['ably.push.admin.deviceRegistrations.remove', { argument: { platform: 'ios' } }],
      ['ably.push.admin.deviceRegistrations.list', { params: { clientId: 'c1' } }],
      ['ably.push.admin.deviceRegistrations.removeWhere', { argument: { clientId: 'c1' } }],
      ['ably.push.admin.channelSubscriptions.save', { argument: { channel: 'news', clientId: 'c1' } }],
      ['ably.push.admin.channelSubscriptions.list', { params: { channel: 'news' } }],
      ['ably.push.admin.channelSubscriptions.listChannels', { params: {} }],
      ['ably.push.admin.channelSubscriptions.remove', { argument: { channel: 'news', clientId: 'c1' } }],
      ['ably.push.admin.channelSubscriptions.removeWhere', { argument: { channel: 'news' } }],
    ]);
    expect(run.result).to.deep.equal({ saved: { id: 'd1', platform: 'ios' }, devices: [] });
  });

  // UTS: temporal/unit/TMPH1/live-activity-inputs-1
  it('TMPH1 - Live Activities', async function () {
    const run = await env.runWorkflow('tmph1LiveActivity');

    expect(run.calls.map((call) => call.name)).to.deep.equal([
      'ably.push.admin.createApnsBroadcast',
      'ably.push.admin.liveActivity.start',
      'ably.push.admin.liveActivity.update',
      'ably.push.admin.liveActivity.end',
    ]);
    expect(run.calls[1].input).to.deep.equal({ argument: { recipient: { channels: ['a'] }, id: 'b1', apns: {} } });
    expect(run.result).to.deep.equal({ messageStoragePolicy: 1 });
  });

  // UTS: temporal/unit/TMPH2a/invalid-push-arguments-0
  it('TMPH2 - push arguments that must be objects', async function () {
    const run = await env.runWorkflow('tmph2InvalidPushArguments');

    for (const error of run.result) {
      expect(error.isApplicationFailure).to.equal(true);
      expect(error.type).to.equal('AblyError');
      expect(error.details.code).to.equal(40003);
    }
    expect(run.result[0].details.message).to.contain('recipient');
    expect(run.result[1].details.message).to.contain('payload');
    expect(run.result[2].details.message).to.contain('params.recipient');
    expect(run.calls).to.have.length(0);
  });
});
