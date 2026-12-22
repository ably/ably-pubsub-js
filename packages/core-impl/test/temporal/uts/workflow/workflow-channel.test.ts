// Derived from uts/temporal/unit/workflow_channel.md in the specification repo.

import { expect } from 'chai';
import { WorkflowTestEnv } from '../workflow-harness';

describe('uts/temporal/unit/workflow_channel', function () {
  this.timeout(180_000);
  const env = new WorkflowTestEnv();

  before(async function () {
    await env.start();
  });

  after(async function () {
    await env.stop();
  });

  function expectInvalidArgument(error: any) {
    expect(error.type).to.equal('AblyError');
    expect(error.details.code).to.equal(40003);
    expect(error.details.statusCode).to.equal(400);
  }

  // UTS: temporal/unit/TMPN1a/same-channel-object-0
  it('TMPN1a - channels.get() caches channels', async function () {
    const run = await env.runWorkflow('tmpn1aChannelsGet');

    expect(run.result).to.deep.equal({
      same: true,
      different: true,
      name: 'chat',
      hasPresence: true,
      hasAnnotations: true,
      hasObject: true,
    });
    expect(run.calls).to.have.length(0);
  });

  // UTS: temporal/unit/TMPN1c/channel-options-rejected-0
  it('TMPN1c - channels.get() rejects channel options', async function () {
    const run = await env.runWorkflow('tmpn1cChannelOptions');

    expectInvalidArgument(run.result);
    expect(run.calls).to.have.length(0);
  });

  // UTS: temporal/unit/TMPN3a/publish-overloads-0
  it('TMPN3 - publish() overloads', async function () {
    const run = await env.runWorkflow('tmpn3PublishOverloads');
    const inputs = run.calls.map((call) => call.input);

    expect(run.calls.every((call) => call.name === 'ably.channel.publish')).to.equal(true);
    expect(inputs[0]).to.deep.equal({
      channel: 'chat',
      messages: [{ name: 'greeting', data: 'hello' }],
      options: { quickAck: true },
    });
    expect(inputs[1]).to.deep.equal({ channel: 'chat', messages: [{ name: null, data: { a: 1 } }] });
    expect(inputs[2]).to.deep.equal({
      channel: 'chat',
      messages: [{ name: 'single', data: 1 }],
      options: { param: 'x' },
    });
    expect(inputs[3]).to.deep.equal({ channel: 'chat', messages: [{ name: 'one' }, { name: 'two' }] });
    expect(run.result).to.deep.equal({ serials: [null] });
  });

  // UTS: temporal/unit/TMPN3d/invalid-first-argument-0
  it('TMPN3d - publish() with an invalid first argument', async function () {
    const run = await env.runWorkflow('tmpn3dInvalidFirstArgument');

    for (const error of run.result) {
      expect(error.isApplicationFailure).to.equal(true);
      expectInvalidArgument(error);
    }
    expect(run.result[0].details.message).to.contain('publish()');
    expect(run.calls).to.have.length(0);
  });

  // UTS: temporal/unit/TMPN4b/serial-argument-0
  it('TMPN4 - serial or message arguments', async function () {
    const run = await env.runWorkflow('tmpn4SerialArguments');

    expect(run.calls[0].input).to.deep.equal({ channel: 'chat', serialOrMessage: 'serial-1' });
    expect(run.calls[1].input).to.deep.equal({ channel: 'chat', serialOrMessage: 'serial-2' });
    expect(run.calls[2].input).to.deep.equal({ channel: 'chat', serialOrMessage: { name: 'no-serial' } });
    expect(run.calls[3].input).to.deep.equal({ channel: 'chat', serialOrMessage: 'serial-3', params: { limit: 5 } });
    expect(run.calls[4].input).to.deep.equal({ channel: 'chat', messageOrSerial: 'serial-4', params: null });
    expect(run.result).to.deep.equal({ serial: 'serial-1', name: 'got' });
  });

  // UTS: temporal/unit/TMPN4d/invalid-serial-argument-0
  it('TMPN4d - invalid serial argument', async function () {
    const run = await env.runWorkflow('tmpn4dInvalidSerialArgument');

    run.result.forEach(expectInvalidArgument);
    expect(run.result[0].details.message).to.contain('getMessage()');
    expect(run.calls).to.have.length(0);
  });

  // UTS: temporal/unit/TMPN5/history-status-input-0
  it('TMPN5 - history() and status()', async function () {
    const run = await env.runWorkflow('tmpn5HistoryStatus');

    expect(run.calls[0].name).to.equal('ably.channel.history');
    expect(run.calls[0].input).to.deep.equal({ channel: 'chat', params: { limit: 10, direction: 'forwards' } });
    expect(run.calls[1].name).to.equal('ably.channel.status');
    expect(run.calls[1].input).to.deep.equal({ channel: 'chat' });
    expect(run.result).to.deep.equal({ items: [], status: { channelId: 'chat' } });
  });

  // UTS: temporal/unit/TMPN6b/message-operation-input-0
  it('TMPN6 - update, delete, append and patch inputs', async function () {
    const run = await env.runWorkflow('tmpn6MessageOperations');

    expect(run.calls.map((call) => call.name)).to.deep.equal([
      'ably.channel.updateMessage',
      'ably.channel.deleteMessage',
      'ably.channel.appendMessage',
      'ably.channel.patchMessage',
    ]);
    expect(run.calls[0].input).to.deep.equal({
      channel: 'chat',
      message: { serial: 's1', data: 'new' },
      operation: { description: 'edit' },
      options: { p: '1' },
    });
    expect(run.calls[1].input.options ?? null).to.equal(null);
    expect(run.calls[2].input.options).to.deep.equal({ p: '2' });
    expect(run.calls[3].input.message).to.deep.equal({
      serial: 's1',
      patches: { data: [{ op: 'append', path: '/t', value: 'x' }] },
    });
    expect(run.result).to.deep.equal({ versionSerial: 'v1' });
  });

  // UTS: temporal/unit/TMPN6a/invalid-message-0
  it('TMPN6a - invalid message', async function () {
    const run = await env.runWorkflow('tmpn6aInvalidMessage');

    run.result.forEach(expectInvalidArgument);
    expect(run.result[0].details.message).to.contain('updateMessage()');
    expect(run.calls).to.have.length(0);
  });

  // UTS: temporal/unit/TMPN7/presence-input-0
  it('TMPN7 - presence', async function () {
    const run = await env.runWorkflow('tmpn7Presence', [], {
      'ably.channel.presence.get': () => ({ items: [{ clientId: 'c1', action: 1 }], links: {} }),
    });

    expect(run.calls[0].name).to.equal('ably.channel.presence.get');
    expect(run.calls[0].input).to.deep.equal({ channel: 'chat', params: { clientId: 'c1' } });
    expect(run.calls[1].name).to.equal('ably.channel.presence.history');
    expect(run.calls[1].input).to.deep.equal({ channel: 'chat' });
    expect(run.result).to.deep.equal([{ clientId: 'c1', action: 1 }]);
  });

  // UTS: temporal/unit/TMPN8a/annotations-input-0
  it('TMPN8 - annotations', async function () {
    const run = await env.runWorkflow('tmpn8Annotations');

    expect(run.calls.map((call) => call.name)).to.deep.equal([
      'ably.channel.annotations.publish',
      'ably.channel.annotations.delete',
      'ably.channel.annotations.get',
    ]);
    expect(run.calls[0].input).to.deep.equal({
      channel: 'chat',
      messageOrSerial: 's1',
      annotation: { type: 'reaction:distinct.v1', name: '👍' },
    });
    expect(run.calls[1].input.messageOrSerial).to.equal('s1');
    expect(run.calls[2].input).to.deep.equal({ channel: 'chat', messageOrSerial: 's1', params: { limit: 2 } });
    expect(run.result).to.equal(null);
  });

  // UTS: temporal/unit/TMPN8a/invalid-annotation-1
  it('TMPN8a - invalid annotation', async function () {
    const run = await env.runWorkflow('tmpn8aInvalidAnnotation');

    run.result.forEach(expectInvalidArgument);
    expect(run.calls).to.have.length(0);
  });
});
