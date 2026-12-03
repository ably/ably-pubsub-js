/**
 * UTS Integration: Realtime Mutable Messages & Annotations Tests
 *
 * Spec points: RTL28, RTL31, RTL32, MPD4, TM9, RTAN1, RTAN2, RTAN4
 * Source: uts/realtime/integration/mutable_messages_test.md
 */

import { expect } from 'chai';
import {
  Ably,
  SANDBOX_ENDPOINT,
  setupSandbox,
  teardownSandbox,
  getApiKey,
  trackClient,
  connectAndWait,
  closeAndWait,
  uniqueChannelName,
  pollUntil,
  pollUntilSuccess,
} from './sandbox';
import { describeEachProtocol } from '../../helpers/protocol_variants';

const ORIGINAL_TEXT = '{ "content" : [ {"text":"Hel"} ], "tmp": 1, "n": 1.0 }';
/** The value of ORIGINAL_TEXT once patched */
const PATCHED_VALUE = { content: [{ text: 'Hello "world"' }, 'end'], n: 1, obj: { spaced: 1 } };

/** The message with the given serial, once its version is versionSerial, or null until then */
async function getVersion(channel: any, serial: string, versionSerial: string | null): Promise<any> {
  const msg = await channel.getMessage(serial);
  return msg.version?.serial === versionSerial ? msg : null;
}

describeEachProtocol('uts/realtime/integration/mutable_messages', function (protocol) {
  this.timeout(120000);

  before(async function () {
    await setupSandbox();
  });

  after(async function () {
    await teardownSandbox();
  });

  /** Connects a publisher and a subscriber, attached to one channel, collecting what the subscriber receives */
  async function connectedPair(channelPrefix: string) {
    const channelName = uniqueChannelName(channelPrefix);
    const options = {
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    };
    const clientA = new Ably.Realtime(options);
    trackClient(clientA);
    const clientB = new Ably.Realtime(options);
    trackClient(clientB);
    await connectAndWait(clientA);
    await connectAndWait(clientB);

    const channelA = clientA.channels.get(channelName);
    const channelB = clientB.channels.get(channelName);
    await channelB.attach();
    const received: any[] = [];
    await channelB.subscribe((msg: any) => received.push(msg));
    await channelA.attach();

    return { clientA, clientB, channelA, channelB, received };
  }

  /**
   * RTL32 — Update a message via realtime and observe on subscriber
   *
   * updateMessage() sends a MESSAGE ProtocolMessage with MESSAGE_UPDATE action.
   * Returns UpdateDeleteResult from ACK.
   */
  // UTS: realtime/integration/RTL32/update-message-observed-0
  it('RTL32 - update message observed on subscriber', async function () {
    const channelName = uniqueChannelName('mutable:rt-update');

    const clientA = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientA);

    const clientB = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientB);

    await connectAndWait(clientA);
    await connectAndWait(clientB);

    const channelA = clientA.channels.get(channelName);
    const channelB = clientB.channels.get(channelName);

    await channelB.attach();

    const received: any[] = [];
    await channelB.subscribe((msg: any) => received.push(msg));

    await channelA.attach();

    await channelA.publish('original', 'v1');

    await pollUntil(() => (received.length >= 1 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    const serial = received[0].serial;

    const updateResult = await channelA.updateMessage({ serial, name: 'updated', data: 'v2' } as any, {
      description: 'edited',
    });

    await pollUntil(() => (received.length >= 2 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    expect(updateResult).to.have.property('versionSerial');
    expect(updateResult.versionSerial).to.be.a('string');
    expect((updateResult.versionSerial as string).length).to.be.greaterThan(0);

    expect(received[0].action).to.equal('message.create');
    expect(received[0].name).to.equal('original');
    expect(received[0].data).to.equal('v1');
    expect(received[0].serial).to.be.a('string');
    expect(received[0].serial.length).to.be.greaterThan(0);

    const updateMsg = received[1];
    expect(updateMsg.action).to.equal('message.update');
    expect(updateMsg.name).to.equal('updated');
    expect(updateMsg.data).to.equal('v2');
    expect(updateMsg.serial).to.equal(serial);

    await closeAndWait(clientA);
    await closeAndWait(clientB);
  });

  /**
   * RTL32 — Delete a message via realtime and observe on subscriber
   *
   * deleteMessage() sends a MESSAGE ProtocolMessage with MESSAGE_DELETE action.
   */
  // UTS: realtime/integration/RTL32/delete-message-observed-1
  it('RTL32 - delete message observed on subscriber', async function () {
    const channelName = uniqueChannelName('mutable:rt-delete');

    const clientA = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientA);

    const clientB = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientB);

    await connectAndWait(clientA);
    await connectAndWait(clientB);

    const channelA = clientA.channels.get(channelName);
    const channelB = clientB.channels.get(channelName);

    await channelB.attach();

    const received: any[] = [];
    await channelB.subscribe((msg: any) => received.push(msg));

    await channelA.attach();

    await channelA.publish('to-delete', 'ephemeral');

    await pollUntil(() => (received.length >= 1 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    const serial = received[0].serial;

    const deleteResult = await channelA.deleteMessage({ serial } as any);

    await pollUntil(() => (received.length >= 2 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    expect(deleteResult).to.have.property('versionSerial');
    expect(deleteResult.versionSerial).to.be.a('string');
    expect((deleteResult.versionSerial as string).length).to.be.greaterThan(0);

    const deleteMsg = received[1];
    expect(deleteMsg.action).to.equal('message.delete');
    expect(deleteMsg.serial).to.equal(serial);

    await closeAndWait(clientA);
    await closeAndWait(clientB);
  });

  /**
   * RTL32 — Append to a message via realtime and observe on subscriber
   *
   * appendMessage() sends a MESSAGE ProtocolMessage with MESSAGE_APPEND action.
   */
  // UTS: realtime/integration/RTL32/append-message-observed-2
  it('RTL32 - append message observed on subscriber', async function () {
    const channelName = uniqueChannelName('mutable:rt-append');

    const clientA = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientA);

    const clientB = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientB);

    await connectAndWait(clientA);
    await connectAndWait(clientB);

    const channelA = clientA.channels.get(channelName);
    const channelB = clientB.channels.get(channelName);

    await channelB.attach();

    const received: any[] = [];
    await channelB.subscribe((msg: any) => received.push(msg));

    await channelA.attach();

    await channelA.publish('appendable', 'original');

    await pollUntil(() => (received.length >= 1 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    const serial = received[0].serial;

    const appendResult = await channelA.appendMessage({ serial, data: 'appended-data' } as any, {
      description: 'thread reply',
    });

    await pollUntil(() => (received.length >= 2 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    expect(appendResult).to.have.property('versionSerial');
    expect(appendResult.versionSerial).to.be.a('string');
    expect((appendResult.versionSerial as string).length).to.be.greaterThan(0);

    const appendMsg = received[1];
    expect(appendMsg.action).to.equal('message.append');
    expect(appendMsg.data).to.equal('appended-data');
    expect(appendMsg.serial).to.equal(serial);

    await closeAndWait(clientA);
    await closeAndWait(clientB);
  });

  /**
   * RTL32 — Full mutation lifecycle: update, append, delete observed in sequence
   *
   * Subscriber receives create -> update -> append -> delete in order.
   */
  // UTS: realtime/integration/RTL32/full-mutation-lifecycle-3
  it('RTL32 - full mutation lifecycle', async function () {
    const channelName = uniqueChannelName('mutable:rt-lifecycle');

    const clientA = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientA);

    const clientB = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientB);

    await connectAndWait(clientA);
    await connectAndWait(clientB);

    const channelA = clientA.channels.get(channelName);
    const channelB = clientB.channels.get(channelName);

    await channelB.attach();

    const received: any[] = [];
    await channelB.subscribe((msg: any) => received.push(msg));

    await channelA.attach();

    // 1. Publish original
    await channelA.publish('lifecycle', 'v1');

    await pollUntil(() => (received.length >= 1 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    const serial = received[0].serial;

    // 2. Update
    await channelA.updateMessage({ serial, name: 'lifecycle', data: 'v2' } as any, { description: 'edit 1' });

    await pollUntil(() => (received.length >= 2 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    // 3. Append
    await channelA.appendMessage({ serial, data: 'reply-data' } as any, { description: 'thread reply' });

    await pollUntil(() => (received.length >= 3 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    // 4. Delete
    await channelA.deleteMessage({ serial } as any);

    await pollUntil(() => (received.length >= 4 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    expect(received).to.have.length(4);

    expect(received[0].action).to.equal('message.create');
    expect(received[0].name).to.equal('lifecycle');
    expect(received[0].data).to.equal('v1');
    expect(received[0].serial).to.equal(serial);

    expect(received[1].action).to.equal('message.update');
    expect(received[1].name).to.equal('lifecycle');
    expect(received[1].data).to.equal('v2');
    expect(received[1].serial).to.equal(serial);

    expect(received[2].action).to.equal('message.append');
    expect(received[2].data).to.equal('reply-data');
    expect(received[2].serial).to.equal(serial);

    expect(received[3].action).to.equal('message.delete');
    expect(received[3].serial).to.equal(serial);

    await closeAndWait(clientA);
    await closeAndWait(clientB);
  });

  /**
   * RTL32, MPD4, TM9 — Patch a message via realtime, observe and apply on subscriber
   *
   * The patch is delivered to a subscriber on a separate connection, with its
   * operations as received per MPD4, and applying it to the original message the
   * subscriber received gives the message that getMessage() returns.
   */
  // UTS: realtime/integration/RTL32/patch-message-observed-4
  it('RTL32 - patch message observed and applied on subscriber', async function () {
    const { clientA, clientB, channelA, channelB, received } = await connectedPair('mutable:rt-patch');

    // Publish a message with JSON object data and headers
    await channelA.publish({
      name: 'patchable',
      data: { content: [{ text: 'Hel' }], status: 'draft', tmp: true },
      extras: { headers: { draft: 'true', author: 'a' } },
    });
    await pollUntil(() => (received.length >= 1 ? true : null), { interval: 200, timeout: 10000 });

    const original = received[0];
    const serial = original.serial;

    // Patch via realtime
    const patchResult = await channelA.patchMessage(
      {
        serial,
        patches: {
          data: [
            { op: 'append', path: '/content/0/text', data: 'lo' },
            { op: 'set', path: '/status', data: 'done' },
            { op: 'set', path: '/count', data: 2 },
            { op: 'set', path: '/content/-', data: { text: 'world' } },
            { op: 'remove', path: '/tmp' },
          ],
          extras: {
            headers: [
              { op: 'set', key: 'status', value: 'complete' },
              { op: 'remove', key: 'draft' },
            ],
          },
        },
      } as any,
      { description: 'patched content' },
    );

    // Wait for client B to receive the patch
    await pollUntil(() => (received.length >= 2 ? true : null), { interval: 200, timeout: 10000 });
    const patchMsg = received[1];

    // Apply the patch to the message client B received
    const patched = Ably.Realtime.Message.applyPatch(original, patchMsg);

    // Read the message that Ably stores
    const stored = await pollUntilSuccess(() => getVersion(channelB, serial, patchResult.versionSerial));

    expect(patchResult.versionSerial).to.be.a('string');
    expect((patchResult.versionSerial as string).length).to.be.greaterThan(0);

    // Client B received the patch, with its operations as received per MPD4
    expect(patchMsg.action).to.equal('message.patch');
    expect(patchMsg.serial).to.equal(serial);
    expect(patchMsg.version.serial).to.equal(patchResult.versionSerial);

    const ops = patchMsg.patches.data;
    expect(ops).to.have.length(5);
    expect(ops[0].op).to.equal('append');
    expect(ops[0].path).to.equal('/content/0/text');
    expect(ops[0].data).to.equal('lo');
    expect(ops[0].encoding || null).to.equal(null);
    expect(ops[1].op).to.equal('set');
    expect(ops[1].path).to.equal('/status');
    expect(ops[1].data).to.equal('done');
    expect(ops[1].encoding || null).to.equal(null);
    // MPD4a — JSON values stay as JSON text, with encoding "json"
    expect(ops[2].op).to.equal('set');
    expect(ops[2].path).to.equal('/count');
    expect(ops[2].data).to.be.a('string');
    expect(JSON.parse(ops[2].data)).to.equal(2);
    expect(ops[2].encoding).to.equal('json');
    expect(ops[3].op).to.equal('set');
    expect(ops[3].path).to.equal('/content/-');
    expect(ops[3].data).to.be.a('string');
    expect(JSON.parse(ops[3].data)).to.deep.equal({ text: 'world' });
    expect(ops[3].encoding).to.equal('json');
    expect(ops[4].op).to.equal('remove');
    expect(ops[4].path).to.equal('/tmp');
    expect(ops[4].data == null).to.equal(true);

    const headers = patchMsg.patches.extras.headers;
    expect(headers).to.deep.equal([
      { op: 'set', key: 'status', value: 'complete' },
      { op: 'remove', key: 'draft' },
    ]);

    // Applying the patch gives the message that Ably stores
    expect(patched.serial).to.equal(serial);
    expect(patched.action).to.equal('message.update');
    expect(stored.action).to.equal('message.update');
    expect(patched.version!.serial).to.equal(stored.version.serial);
    expect(patched.data).to.deep.equal({
      content: [{ text: 'Hello' }, { text: 'world' }],
      status: 'done',
      count: 2,
    });
    expect(stored.data).to.deep.equal(patched.data);
    expect(patched.extras.headers).to.deep.equal({ author: 'a', status: 'complete' });
    expect(stored.extras.headers).to.deep.equal(patched.extras.headers);

    await closeAndWait(clientA);
    await closeAndWait(clientB);
  });

  /**
   * RTL32, TM9f5 — Patch applied to JSON text matches the stored value
   *
   * Applying a received patch to JSON text gives JSON text representing the
   * same value as the text that getMessage() returns. The test compares the
   * parsed values, not the text.
   */
  // UTS: realtime/integration/RTL32/patch-json-text-apply-5
  it('RTL32 - patch applied to JSON text matches the stored value', async function () {
    const { clientA, clientB, channelA, channelB, received } = await connectedPair('mutable:rt-patch-text');

    // A string, not an object: it is sent, stored and delivered as text
    await channelA.publish('text', ORIGINAL_TEXT);
    await pollUntil(() => (received.length >= 1 ? true : null), { interval: 200, timeout: 10000 });

    const original = received[0];
    const serial = original.serial;

    const patchResult = await channelA.patchMessage({
      serial,
      patches: {
        data: [
          { op: 'append', path: '/content/0/text', data: 'lo "world"' },
          { op: 'set', path: '/content/-', data: 'end' },
          { op: 'remove', path: '/tmp' },
          { op: 'set', path: '/obj', data: { spaced: 1 } },
        ],
      },
    } as any);

    await pollUntil(() => (received.length >= 2 ? true : null), { interval: 200, timeout: 10000 });

    const patched = Ably.Realtime.Message.applyPatch(original, received[1]);

    const stored = await pollUntilSuccess(() => getVersion(channelB, serial, patchResult.versionSerial));

    expect(original.data).to.equal(ORIGINAL_TEXT);
    expect(patched.data).to.be.a('string');
    expect(JSON.parse(patched.data)).to.deep.equal(PATCHED_VALUE);
    expect(patched.encoding || null).to.equal(null);
    expect(stored.data).to.be.a('string');
    expect(JSON.parse(stored.data)).to.deep.equal(JSON.parse(patched.data));

    await closeAndWait(clientA);
    await closeAndWait(clientB);
  });

  /**
   * RTL28, RTL31 — getMessage and getMessageVersions from realtime channel
   *
   * RTL28: RealtimeChannel#getMessage same as HttpChannel#getMessage.
   * RTL31: RealtimeChannel#getMessageVersions same as HttpChannel#getMessageVersions.
   */
  // UTS: realtime/integration/RTL28/get-message-and-versions-0
  it('RTL28/RTL31 - getMessage and getMessageVersions', async function () {
    const channelName = uniqueChannelName('mutable:rt-get-versions');

    const client = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(client);

    await connectAndWait(client);

    const channel = client.channels.get(channelName);
    await channel.attach();

    const received: any[] = [];
    await channel.subscribe((msg: any) => received.push(msg));

    await channel.publish('versioned', 'v1');

    await pollUntil(() => (received.length >= 1 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    const serial = received[0].serial;

    await channel.updateMessage({ serial, data: 'v2' } as any, { description: 'first edit' });
    await channel.updateMessage({ serial, data: 'v3' } as any, { description: 'second edit' });

    // The message store is eventually consistent: poll until the second update is
    // visible rather than sleeping a fixed interval before the HTTP-based reads
    // (a found message may still be a stale version).
    const msg = await pollUntilSuccess(async () => {
      const m = await channel.getMessage(serial);
      if (m.action === 'message.update' && m.data === 'v3') return m;
      return null;
    });

    expect(msg).to.be.an('object');
    expect(msg.serial).to.equal(serial);
    expect(msg.data).to.equal('v3');
    expect(msg.action).to.equal('message.update');

    const versions = await pollUntilSuccess(async () => {
      const result = await channel.getMessageVersions(serial);
      if (result.items.length >= 3) return result;
      return null;
    });

    expect(versions).to.have.property('items');
    expect(versions.items.length).to.be.at.least(3);

    for (const item of versions.items) {
      expect(item).to.be.an('object');
      expect(item.serial).to.equal(serial);
    }

    await closeAndWait(client);
  });

  /**
   * RTAN1, RTAN2, RTAN4 — Annotation publish, subscribe, and delete via realtime
   *
   * RTAN1c: publish sends ANNOTATION ProtocolMessage.
   * RTAN2a: delete sends ANNOTATION_DELETE.
   * RTAN4b: annotations delivered to subscribers.
   */
  // UTS: realtime/integration/RTAN1/annotation-publish-delete-0
  it('RTAN1/RTAN2/RTAN4 - annotation publish, subscribe, and delete', async function () {
    const channelName = uniqueChannelName('mutable:rt-annotations');

    const clientA = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientA);

    const clientB = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientB);

    await connectAndWait(clientA);
    await connectAndWait(clientB);

    const channelA = clientA.channels.get(channelName, {
      modes: ['PUBLISH', 'SUBSCRIBE', 'ANNOTATION_PUBLISH', 'ANNOTATION_SUBSCRIBE'],
    });
    const channelB = clientB.channels.get(channelName, {
      modes: ['SUBSCRIBE', 'ANNOTATION_SUBSCRIBE'],
    });

    await channelB.attach();

    const receivedAnnotations: any[] = [];
    await channelB.annotations.subscribe((ann: any) => {
      receivedAnnotations.push(ann);
    });

    const receivedMessages: any[] = [];
    await channelA.subscribe((msg: any) => receivedMessages.push(msg));

    await channelA.attach();

    await channelA.publish('annotatable', 'content');

    await pollUntil(() => (receivedMessages.length >= 1 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    const serial = receivedMessages[0].serial;

    await channelA.annotations.publish(serial, {
      type: 'com.ably.reactions',
      name: 'like',
    });

    await pollUntil(() => (receivedAnnotations.length >= 1 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    await channelA.annotations.delete(serial, {
      type: 'com.ably.reactions',
      name: 'like',
    });

    await pollUntil(() => (receivedAnnotations.length >= 2 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    expect(receivedAnnotations).to.have.length(2);

    const createAnn = receivedAnnotations[0];
    expect(createAnn.action).to.equal('annotation.create');
    expect(createAnn.type).to.equal('com.ably.reactions');
    expect(createAnn.name).to.equal('like');
    expect(createAnn.messageSerial).to.equal(serial);

    const deleteAnn = receivedAnnotations[1];
    expect(deleteAnn.action).to.equal('annotation.delete');
    expect(deleteAnn.type).to.equal('com.ably.reactions');
    expect(deleteAnn.name).to.equal('like');
    expect(deleteAnn.messageSerial).to.equal(serial);

    await closeAndWait(clientA);
    await closeAndWait(clientB);
  });

  /**
   * RTAN4c — Annotation subscribe with type filtering
   *
   * Subscribe with a type filter delivers only annotations whose type matches.
   */
  // UTS: realtime/integration/RTAN4c/annotation-type-filtering-0
  it('RTAN4c - annotation type filtering', async function () {
    const channelName = uniqueChannelName('mutable:rt-ann-filter');

    const clientA = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientA);

    const clientB = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(clientB);

    await connectAndWait(clientA);
    await connectAndWait(clientB);

    const channelA = clientA.channels.get(channelName, {
      modes: ['PUBLISH', 'SUBSCRIBE', 'ANNOTATION_PUBLISH', 'ANNOTATION_SUBSCRIBE'],
    });
    const channelB = clientB.channels.get(channelName, {
      modes: ['SUBSCRIBE', 'ANNOTATION_SUBSCRIBE'],
    });

    await channelB.attach();

    const filteredAnnotations: any[] = [];
    await channelB.annotations.subscribe('com.ably.reactions', (ann: any) => {
      filteredAnnotations.push(ann);
    });

    const allAnnotations: any[] = [];
    await channelB.annotations.subscribe((ann: any) => {
      allAnnotations.push(ann);
    });

    const receivedMessages: any[] = [];
    await channelA.subscribe((msg: any) => receivedMessages.push(msg));

    await channelA.attach();

    await channelA.publish('multi-type', 'content');

    await pollUntil(() => (receivedMessages.length >= 1 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    const serial = receivedMessages[0].serial;

    await channelA.annotations.publish(serial, {
      type: 'com.ably.reactions',
      name: 'like',
    });
    await channelA.annotations.publish(serial, {
      type: 'com.example.comments',
      name: 'comment',
    });
    await channelA.annotations.publish(serial, {
      type: 'com.ably.reactions',
      name: 'heart',
    });

    await pollUntil(() => (allAnnotations.length >= 3 ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    expect(allAnnotations).to.have.length(3);

    expect(filteredAnnotations).to.have.length(2);
    expect(filteredAnnotations[0].type).to.equal('com.ably.reactions');
    expect(filteredAnnotations[0].name).to.equal('like');
    expect(filteredAnnotations[1].type).to.equal('com.ably.reactions');
    expect(filteredAnnotations[1].name).to.equal('heart');

    await closeAndWait(clientA);
    await closeAndWait(clientB);
  });

  /**
   * RTAN4d — Annotation subscribe implicitly attaches channel
   *
   * Calling annotations.subscribe() on an unattached channel triggers implicit attach.
   */
  // UTS: realtime/integration/RTAN4d/annotation-implicit-attach-0
  it('RTAN4d - annotation subscribe implicitly attaches channel', async function () {
    const channelName = uniqueChannelName('mutable:rt-ann-implicit-attach');

    const client = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(client);

    await connectAndWait(client);

    const channel = client.channels.get(channelName, {
      modes: ['ANNOTATION_SUBSCRIBE'],
    });

    expect(channel.state).to.equal('initialized');

    await channel.annotations.subscribe((_ann: any) => {
      // no-op
    });

    await pollUntil(() => (channel.state === 'attached' ? true : null), {
      interval: 200,
      timeout: 10000,
    });

    expect(channel.state).to.equal('attached');

    await closeAndWait(client);
  });
});
