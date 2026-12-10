/**
 * UTS: Realtime Publisher Channel Tests
 *
 * Spec points: RCP7, RCP8, RCP11
 * Source: uts/channel_pool/unit/publisher_channel.md
 */

import { expect } from 'chai';
import { MockHttpClient } from '../../mock_http';
import { installMockHttp, restoreAll, flushAsync, pollUntil } from '../../helpers';
import {
  setupPool,
  clientsFor,
  hasChannel,
  releaseAcks,
  releaseHeld,
  expectRejection,
  MESSAGE,
  ATTACH,
  ANNOTATION,
} from '../helpers/pool_harness';

describe('uts/channel_pool/unit/publisher_channel', function () {
  afterEach(function () {
    restoreAll();
  });

  // UTS: channel_pool/unit/RCP7c/get-never-fails-0
  it('RCP7c - get does not fail and performs no I/O, in any pool state', async function () {
    const harness = setupPool({ size: 1 });

    const beforeOpen = harness.pool.get('a');
    await harness.pool.open();
    const whileOpen = harness.pool.get('b');
    await flushAsync();
    const sentWhileOpen = harness.sent.length;
    const hasB = hasChannel(harness.clients[0], 'b');
    await harness.pool.close();
    const afterClose = harness.pool.get('c');

    expect(beforeOpen.name).to.equal('a');
    expect(whileOpen.name).to.equal('b');
    expect(afterClose.name).to.equal('c');
    expect(sentWhileOpen).to.equal(0);
    expect(hasB).to.equal(false);
  });

  // UTS: channel_pool/unit/RCP7b/distinct-handles-0
  it('RCP7b, RCP11c - each get returns a distinct handle, released independently', async function () {
    const harness = setupPool({ size: 1 });
    await harness.pool.open();

    const first = harness.pool.get('chat');
    const second = harness.pool.get('chat');
    first.release();
    const result = await second.publish('e', 'd');

    expect(first).to.not.equal(second);
    expect(result.serials).to.deep.equal(['serial-0-0']);
  });

  // UTS: channel_pool/unit/RCP8b1/publish-without-attach-0
  it('RCP8a, RCP8b1, RCP8f - publish passes the message to the channel without attaching', async function () {
    const harness = setupPool({ size: 1 });
    await harness.pool.open();
    const channel = harness.pool.get('chat');

    const result = await channel.publish('greeting', 'hello');

    expect(channel.name).to.equal('chat');
    expect(result.serials).to.deep.equal(['serial-0-0']);
    expect(harness.sent.map((s) => s.msg.action)).to.deep.equal([MESSAGE]);
    expect(harness.sent[0].msg.channel).to.equal('chat');
    expect(harness.sent[0].msg.messages[0]).to.include({ name: 'greeting', data: 'hello' });
    expect(harness.clients[0].channels.get('chat').state).to.equal('initialized');
  });

  // UTS: channel_pool/unit/RCP8b/every-operation-0
  it('RCP8b - every operation is passed to the channel', async function () {
    const harness = setupPool({ size: 1 });
    await harness.pool.open();
    const channel = harness.pool.get('chat');

    await channel.publish([{ name: 'a' }, { name: 'b' }]);
    await channel.publish({ name: 'c' });
    await channel.publish('d', 'x');
    await channel.updateMessage({ serial: 's1', data: 'edited' } as any);
    await channel.appendMessage({ serial: 's1', data: ' more' } as any);
    await channel.deleteMessage({ serial: 's1' } as any);
    await channel.patchMessage({
      serial: 's1',
      patches: { data: [{ op: 'append', path: '/text', data: 'lo' }] },
    } as any);
    await channel.annotations.publish('s1', { type: 'reaction:distinct.v1', name: 'like' });
    await channel.annotations.delete('s1', { type: 'reaction:distinct.v1', name: 'like' });

    expect(harness.sent.map((s) => s.msg.action)).to.deep.equal([
      MESSAGE,
      MESSAGE,
      MESSAGE,
      MESSAGE,
      MESSAGE,
      MESSAGE,
      MESSAGE,
      ANNOTATION,
      ANNOTATION,
    ]);
    expect(harness.sent[0].msg.messages.map((m: any) => m.name)).to.deep.equal(['a', 'b']);
    expect(harness.sent[1].msg.messages[0].name).to.equal('c');
    expect(harness.sent[2].msg.messages[0].name).to.equal('d');
    // MESSAGE_UPDATE, MESSAGE_APPEND, MESSAGE_DELETE, MESSAGE_PATCH (TM5)
    expect(harness.sent.slice(3, 7).map((s) => s.msg.messages[0].action)).to.deep.equal([1, 5, 2, 6]);
    expect(harness.sent.every((s) => s.msg.channel === 'chat')).to.equal(true);
  });

  // UTS: channel_pool/unit/RCP8b3/get-message-rest-0
  it('RCP8b3 - getMessage reads the message over REST without attaching', async function () {
    const harness = setupPool({ size: 1 });
    const paths: string[] = [];
    installMockHttp(
      new MockHttpClient({
        onConnectionAttempt: (conn) => conn.respond_with_success(),
        onRequest: (req) => {
          paths.push(req.path);
          req.respond_with(200, { name: 'reply', data: 'hello', serial: 's1' }, { 'content-type': 'application/json' });
        },
      }),
    );
    await harness.pool.open();
    const channel = harness.pool.get('chat');

    const message = await channel.getMessage('s1');

    expect(message).to.include({ name: 'reply', data: 'hello', serial: 's1' });
    expect(paths).to.deep.equal([`/channels/${encodeURIComponent('chat')}/messages/${encodeURIComponent('s1')}`]);
    expect(harness.sent.filter((s) => s.msg.action === ATTACH)).to.deep.equal([]);
  });

  // UTS: channel_pool/unit/RCP8c1/released-handle-0
  it('RCP8c1 - an operation on a released handle fails with 40000', async function () {
    const harness = setupPool({ size: 1 });
    await harness.pool.open();
    const channel = harness.pool.get('chat');
    channel.release();

    const errors = [await expectRejection(channel.publish('e', 'd')), await expectRejection(channel.getMessage('s1'))];

    for (const error of errors) {
      expect(error.code).to.equal(40000);
      expect(error.statusCode).to.equal(400);
    }
    expect(harness.sent).to.deep.equal([]);
  });

  // UTS: channel_pool/unit/RCP8c1/released-before-pool-state-1
  it('RCP8c - a released handle is checked before the pool state', async function () {
    const harness = setupPool({ size: 1 });
    await harness.pool.open();
    const channel = harness.pool.get('chat');
    channel.release();
    await harness.pool.close();

    const error = await expectRejection(channel.publish('e', 'd'));

    expect(error.code).to.equal(40000);
  });

  // UTS: channel_pool/unit/RCP8c2/before-open-0
  it('RCP8c2 - an operation before open fails with 40000', async function () {
    const harness = setupPool({ size: 1 });
    const channel = harness.pool.get('chat');

    const errors = [await expectRejection(channel.publish('e', 'd')), await expectRejection(channel.getMessage('s1'))];

    for (const error of errors) {
      expect(error.code).to.equal(40000);
      expect(error.statusCode).to.equal(400);
    }
    expect(harness.clients).to.have.length(0);
  });

  // UTS: channel_pool/unit/RCP8d/operation-while-opening-0
  it('RCP8d - an operation while the pool is opening goes ahead', async function () {
    const harness = setupPool({ size: 1 });
    harness.hold.add(0);

    const opening = harness.pool.open();
    const published = harness.pool.get('chat').publish('e', 'd');
    await pollUntil(() => harness.held.has(0));
    await flushAsync();
    const sentBeforeConnected = clientsFor(harness, 'chat').length;

    releaseHeld(harness, 0);
    await opening;
    const result = await published;

    expect(sentBeforeConnected).to.equal(0);
    expect(result.serials).to.deep.equal(['serial-0-0']);
    expect(clientsFor(harness, 'chat')).to.deep.equal([0]);
  });

  // UTS: channel_pool/unit/RCP8h/dispose-releases-0
  it('RCP8h - disposing a handle releases it', async function () {
    const harness = setupPool({ size: 1 });
    await harness.pool.open();
    const channel = harness.pool.get('chat');

    channel[Symbol.dispose]();
    const error = await expectRejection(channel.publish('e', 'd'));

    expect(error.code).to.equal(40000);
  });

  // UTS: channel_pool/unit/RCP11b/release-last-handle-0
  it('RCP11b - the channel object is released once every handle is released', async function () {
    const harness = setupPool({ size: 1 });
    await harness.pool.open();
    const first = harness.pool.get('chat');
    const second = harness.pool.get('chat');
    await first.publish('e', 'd');

    expect(hasChannel(harness.clients[0], 'chat')).to.equal(true);
    first.release();
    expect(hasChannel(harness.clients[0], 'chat')).to.equal(true);
    second.release();
    expect(hasChannel(harness.clients[0], 'chat')).to.equal(false);
  });

  // UTS: channel_pool/unit/RCP11c/release-idempotent-0
  it('RCP11c - a second release of a handle takes no action', async function () {
    const harness = setupPool({ size: 2 });
    await harness.pool.open();
    const held = harness.pool.get('chat');
    const released = harness.pool.get('chat');
    await held.publish('e', '1');
    const [bound] = clientsFor(harness, 'chat');

    released.release();
    released.release();
    expect(hasChannel(harness.clients[bound], 'chat')).to.equal(true);

    held.release();
    expect(hasChannel(harness.clients[bound], 'chat')).to.equal(false);
  });

  // UTS: channel_pool/unit/RCP11a/binding-kept-while-in-flight-0
  it('RCP11a, RCP11d - a name keeps its binding while an operation on it is in flight', async function () {
    const harness = setupPool({ size: 2 });
    await harness.pool.open();
    harness.holdAcks = true;

    const first = harness.pool.get('chat');
    const published = first.publish('e', '1');
    await pollUntil(() => clientsFor(harness, 'chat').length === 1);
    const [bound] = clientsFor(harness, 'chat');
    first.release();
    const stillHeld = hasChannel(harness.clients[bound], 'chat');

    const second = harness.pool.get('chat');
    const republished = second.publish('e', '2');
    await pollUntil(() => clientsFor(harness, 'chat').length === 2);
    releaseAcks(harness);
    await published;
    await republished;
    second.release();

    expect(stillHeld).to.equal(true);
    expect(clientsFor(harness, 'chat')).to.deep.equal([bound, bound]);
    expect(hasChannel(harness.clients[bound], 'chat')).to.equal(false);
  });

  // UTS: channel_pool/unit/RCP11b/released-name-frees-client-1
  it("RCP11b, RCP9e - a released name no longer counts towards its client's bound count", async function () {
    const harness = setupPool({ size: 2 });
    await harness.pool.open();
    const a = harness.pool.get('a');
    const b = harness.pool.get('b');
    await a.publish('e', 'd');
    await b.publish('e', 'd');

    a.release();
    await harness.pool.get('c').publish('e', 'd');

    expect(clientsFor(harness, 'a')).to.not.deep.equal(clientsFor(harness, 'b'));
    expect(clientsFor(harness, 'c')).to.deep.equal(clientsFor(harness, 'a'));
  });
});
