/**
 * UTS Integration: REST Mutable Messages Tests
 *
 * Spec points: RSL1n, RSL11, RSL14, RSL15, RSL15g, RSL15h, MPD3, TM9f5, RSAN1, RSAN2, RSAN3
 * Source: uts/rest/integration/mutable_messages.md
 */

import { expect } from 'chai';
import {
  Ably,
  SANDBOX_ENDPOINT,
  setupSandbox,
  teardownSandbox,
  getApiKey,
  uniqueChannelName,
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

describeEachProtocol('uts/rest/integration/mutable_messages', function (protocol) {
  this.timeout(120000);

  before(async function () {
    await setupSandbox();
  });

  after(async function () {
    await teardownSandbox();
  });

  /**
   * RSL1n - publish returns serials from sandbox (single message)
   *
   * On success, returns a PublishResult containing message serials.
   */
  // UTS: rest/integration/RSL1n/publish-returns-serials-0.1
  it('RSL1n - single message publish returns result with serial', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channelName = uniqueChannelName('mutable:test-RSL1n-serials');
    const channel = client.channels.get(channelName);

    const result = await channel.publish('event1', 'data1');

    expect(result).to.have.property('serials');
    expect(result.serials).to.be.an('array');
    expect(result.serials).to.have.length(1);
    expect(result.serials[0]).to.be.a('string');
    expect((result.serials[0] as string).length).to.be.greaterThan(0);
  });

  /**
   * RSL1n - publish returns serials from sandbox (multiple messages)
   *
   * Multiple message publish returns matching count, all unique.
   */
  // UTS: rest/integration/RSL1n/publish-returns-serials-0
  it('RSL1n - multiple message publish returns unique serials', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channelName = uniqueChannelName('mutable:test-RSL1n-serials-multi');
    const channel = client.channels.get(channelName);

    const result = await channel.publish([
      { name: 'event2', data: 'data2' },
      { name: 'event3', data: 'data3' },
      { name: 'event4', data: 'data4' },
    ]);

    expect(result.serials).to.be.an('array');
    expect(result.serials).to.have.length(3);

    for (const serial of result.serials) {
      expect(serial).to.be.a('string');
      expect((serial as string).length).to.be.greaterThan(0);
    }

    // All serials should be unique
    expect(result.serials[0]).to.not.equal(result.serials[1]);
    expect(result.serials[1]).to.not.equal(result.serials[2]);
  });

  /**
   * RSL11 - getMessage retrieves published message
   *
   * A published message can be retrieved by its serial.
   */
  // UTS: rest/integration/RSL11/get-message-by-serial-0
  it('RSL11 - getMessage retrieves a published message by serial', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channelName = uniqueChannelName('mutable:test-RSL11-getMessage');
    const channel = client.channels.get(channelName);

    // Publish a message and get its serial
    const publishResult = await channel.publish('test-event', 'hello world');
    const serial = publishResult.serials[0] as string;

    // Retrieve the message by serial (polled: the store is eventually consistent and
    // getMessage throws not-found until the just-published message is visible)
    const msg = await pollUntilSuccess(() => channel.getMessage(serial));

    expect(msg).to.be.an('object');
    expect(msg.name).to.equal('test-event');
    expect(msg.data).to.equal('hello world');
    expect(msg.serial).to.equal(serial);
    expect(msg.action).to.equal('message.create');
    expect(msg.timestamp).to.be.a('number');
  });

  /**
   * RSL15 - updateMessage updates a published message
   *
   * A published message can be updated and the update is visible via getMessage().
   */
  // UTS: rest/integration/RSL15/update-message-0
  it('RSL15 - updateMessage updates a published message', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channelName = uniqueChannelName('mutable:test-RSL15-update');
    const channel = client.channels.get(channelName);

    // Publish original message
    const publishResult = await channel.publish('original', 'original-data');
    const serial = publishResult.serials[0] as string;

    // Update the message
    const updateResult = await channel.updateMessage({ serial, name: 'updated', data: 'updated-data' } as any, {
      description: 'edited content',
    });

    // Update returns a version serial
    expect(updateResult).to.have.property('versionSerial');
    expect(updateResult.versionSerial).to.be.a('string');
    expect((updateResult.versionSerial as string).length).to.be.greaterThan(0);

    // Verify via getMessage -- poll until the update is visible
    const updatedMsg = await pollUntilSuccess(async () => {
      const msg = await channel.getMessage(serial);
      if (msg.action === 'message.update') return msg;
      return null;
    });

    expect(updatedMsg.name).to.equal('updated');
    expect(updatedMsg.data).to.equal('updated-data');
    expect(updatedMsg.action).to.equal('message.update');
    expect(updatedMsg.version).to.be.an('object');
    expect(updatedMsg.version!.description).to.equal('edited content');
  });

  /**
   * RSL15 - deleteMessage deletes a published message
   *
   * A published message can be deleted and the delete is visible via getMessage().
   */
  // UTS: rest/integration/RSL15/delete-message-1
  it('RSL15 - deleteMessage deletes a published message', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channelName = uniqueChannelName('mutable:test-RSL15-delete');
    const channel = client.channels.get(channelName);

    // Publish original message
    const publishResult = await channel.publish('to-delete', 'delete-me');
    const serial = publishResult.serials[0] as string;

    // Delete the message
    const deleteResult = await channel.deleteMessage({ serial } as any);

    expect(deleteResult).to.have.property('versionSerial');
    expect(deleteResult.versionSerial).to.be.a('string');
    expect((deleteResult.versionSerial as string).length).to.be.greaterThan(0);

    // Verify via getMessage -- poll until the delete is visible
    const deletedMsg = await pollUntilSuccess(async () => {
      const msg = await channel.getMessage(serial);
      if (msg.action === 'message.delete') return msg;
      return null;
    });

    expect(deletedMsg.action).to.equal('message.delete');
  });

  /**
   * RSL14 - getMessageVersions returns version history
   *
   * Version history contains the original and all updates.
   */
  // UTS: rest/integration/RSL14/get-message-versions-0
  it('RSL14 - getMessageVersions returns version history', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channelName = uniqueChannelName('mutable:test-RSL14-versions');
    const channel = client.channels.get(channelName);

    // Publish original
    const publishResult = await channel.publish('versioned', 'v1');
    const serial = publishResult.serials[0] as string;

    // Update twice
    await channel.updateMessage({ serial, data: 'v2' } as any, { description: 'first edit' });
    await channel.updateMessage({ serial, data: 'v3' } as any, { description: 'second edit' });

    // Poll version history until all versions appear
    const versions = await pollUntilSuccess(async () => {
      const result = await channel.getMessageVersions(serial);
      if (result.items.length >= 3) return result;
      return null;
    });

    expect(versions.items.length).to.be.at.least(3);

    // All items should be Messages with the same serial
    for (const item of versions.items) {
      expect(item).to.be.an('object');
      expect(item.serial).to.equal(serial);
    }
  });

  /**
   * RSL15 - appendMessage appends to a published message
   *
   * A message can be appended to.
   */
  // UTS: rest/integration/RSL15/append-message-2
  it('RSL15 - appendMessage appends to a published message', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channelName = uniqueChannelName('mutable:test-RSL15-append');
    const channel = client.channels.get(channelName);

    // Publish original
    const publishResult = await channel.publish('appendable', 'original');
    const serial = publishResult.serials[0] as string;

    // Append to the message
    const appendResult = await channel.appendMessage({ serial, data: 'appended-data' } as any, {
      description: 'appended content',
    });

    expect(appendResult).to.have.property('versionSerial');
    expect(appendResult.versionSerial).to.be.a('string');
    expect((appendResult.versionSerial as string).length).to.be.greaterThan(0);
  });

  /**
   * RSL15 - patchMessage patches values inside JSON data and headers
   *
   * Ably accepts the patches the SDK sends, and applies its data and header
   * operations to the stored message, as getMessage() shows.
   */
  // UTS: rest/integration/RSL15/patch-message-3
  it('RSL15 - patchMessage patches values inside JSON data and headers', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channel = client.channels.get(uniqueChannelName('mutable:test-RSL15-patch'));

    // Publish a message with JSON object data and headers
    const publishResult = await channel.publish({
      name: 'patchable',
      data: { content: [{ text: 'Hel' }], status: 'draft', tmp: true },
      extras: { headers: { draft: 'true', author: 'a' } },
    });
    const serial = publishResult.serials[0] as string;

    // Patch values inside data, and the headers
    const patchResult = await channel.patchMessage(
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

    expect(patchResult.versionSerial).to.be.a('string');
    expect((patchResult.versionSerial as string).length).to.be.greaterThan(0);

    // Poll until the patched version is visible
    const patchedMsg = await pollUntilSuccess(() => getVersion(channel, serial, patchResult.versionSerial));

    expect(patchedMsg.serial).to.equal(serial);
    expect(patchedMsg.name).to.equal('patchable');
    expect(patchedMsg.action).to.equal('message.update');
    expect(patchedMsg.version!.description).to.equal('patched content');
    expect(patchedMsg.data).to.deep.equal({
      content: [{ text: 'Hello' }, { text: 'world' }],
      status: 'done',
      count: 2,
    });
    expect(patchedMsg.extras.headers).to.deep.equal({ author: 'a', status: 'complete' });
  });

  /**
   * RSL15g, MPD3 - patch values of every type are applied as sent
   *
   * Ably decodes the value of each operation, as the SDK encodes it with the
   * current protocol, into the value that the SDK was given.
   */
  // UTS: rest/integration/RSL15g/patch-values-round-trip-0
  it('RSL15g - patch values of every type are applied as sent', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channel = client.channels.get(uniqueChannelName('mutable:test-RSL15g-values'));

    const publishResult = await channel.publish('values', { initial: true });
    const serial = publishResult.serials[0] as string;

    const patchResult = await channel.patchMessage({
      serial,
      patches: {
        data: [
          { op: 'set', path: '/string', data: 'text' },
          { op: 'set', path: '/number', data: 42 },
          { op: 'set', path: '/boolean', data: false },
          { op: 'set', path: '/null', data: null },
          { op: 'set', path: '/object', data: { b: 1 } },
          { op: 'set', path: '/array', data: [1, 'two'] },
        ],
      },
    } as any);

    const patchedMsg = await pollUntilSuccess(() => getVersion(channel, serial, patchResult.versionSerial));

    expect(patchedMsg.data).to.deep.equal({
      initial: true,
      string: 'text',
      number: 42,
      boolean: false,
      null: null,
      object: { b: 1 },
      array: [1, 'two'],
    });
  });

  /**
   * RSL15, TM9f5 - patchMessage patches JSON text held in string data
   *
   * Ably patches JSON text and stores JSON text with the value that
   * Message.applyPatch is specified to give. The test compares the parsed
   * value, not the text.
   */
  // UTS: rest/integration/RSL15/patch-json-text-4
  it('RSL15 - patchMessage patches JSON text held in string data', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channel = client.channels.get(uniqueChannelName('mutable:test-RSL15-patch-text'));

    // A string, not an object: it is sent and stored as text, with no encoding
    const publishResult = await channel.publish('text', ORIGINAL_TEXT);
    const serial = publishResult.serials[0] as string;

    const patchResult = await channel.patchMessage({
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

    const patchedMsg = await pollUntilSuccess(() => getVersion(channel, serial, patchResult.versionSerial));

    expect(patchedMsg.data).to.be.a('string');
    expect(JSON.parse(patchedMsg.data)).to.deep.equal(PATCHED_VALUE);
    expect(patchedMsg.encoding || null).to.equal(null);
  });

  /**
   * RSL15h - patchMessage fails on an encrypted channel, while updateMessage works
   *
   * The patch is not sent: the stored message has only the original version
   * and the update's, whose data is encrypted and decrypted.
   */
  // UTS: rest/integration/RSL15h/patch-encrypted-channel-rejected-0
  it('RSL15h - patchMessage fails on an encrypted channel, while updateMessage works', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channel = client.channels.get(uniqueChannelName('mutable:test-RSL15h-encrypted'), {
      cipher: { key: Buffer.from('WUP6u0K7MXI5Zeo0VppPwg==', 'base64'), algorithm: 'aes', mode: 'cbc' },
    });

    const publishResult = await channel.publish('secret', { text: 'Hel' });
    const serial = publishResult.serials[0] as string;

    let patchError: any;
    try {
      await channel.patchMessage({
        serial,
        patches: { data: [{ op: 'append', path: '/text', data: 'lo' }] },
      } as any);
    } catch (err) {
      patchError = err;
    }

    const updateResult = await channel.updateMessage({ serial, data: { text: 'Hello' } } as any, {
      description: 'updated',
    });

    const updatedMsg = await pollUntilSuccess(() => getVersion(channel, serial, updateResult.versionSerial));

    const versions = await pollUntilSuccess(async () => {
      const page = await channel.getMessageVersions(serial);
      return page.items.length >= 2 ? page : null;
    });

    expect(patchError, 'expected patchMessage to fail').to.exist;
    expect(patchError.code).to.equal(40000);
    expect(patchError.statusCode).to.equal(400);

    expect(updatedMsg.action).to.equal('message.update');
    expect(updatedMsg.data).to.deep.equal({ text: 'Hello' });
    expect(updatedMsg.version.description).to.equal('updated');

    // The original and the update, and no version from the patch
    expect(versions.items).to.have.length(2);
    for (const item of versions.items) {
      expect([serial, updateResult.versionSerial]).to.include(item.version!.serial);
    }
  });

  /**
   * RSAN1, RSAN2 - publish and delete annotations on a message
   *
   * Tests the full annotation lifecycle: create, verify, delete.
   */
  // UTS: rest/integration/RSAN1/annotation-lifecycle-0
  it('RSAN1/RSAN2/RSAN3 - annotation lifecycle: publish, get, delete', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channelName = uniqueChannelName('mutable:test-RSAN-lifecycle');
    const channel = client.channels.get(channelName);

    // Publish a message to annotate
    const publishResult = await channel.publish('annotatable', 'content');
    const serial = publishResult.serials[0] as string;

    // Create an annotation
    await channel.annotations.publish(serial, {
      type: 'com.ably.reactions',
      name: 'like',
    });

    // Verify annotation exists -- poll until it appears
    const annotations = await pollUntilSuccess(async () => {
      const result = await channel.annotations.get(serial, null);
      if (result.items.length >= 1) return result;
      return null;
    });

    expect(annotations.items.length).to.be.at.least(1);

    let found = false;
    for (const ann of annotations.items) {
      if (ann.type === 'com.ably.reactions' && ann.name === 'like') {
        found = true;
        expect(ann.action).to.equal('annotation.create');
        expect(ann.messageSerial).to.equal(serial);
      }
    }
    expect(found).to.equal(true);

    // Delete the annotation
    await channel.annotations.delete(serial, {
      type: 'com.ably.reactions',
      name: 'like',
    });
  });

  /**
   * RSAN3 - get annotations returns PaginatedResult
   *
   * Multiple annotations can be retrieved as a paginated result.
   */
  // UTS: rest/integration/RSAN3/get-annotations-paginated-0
  it('RSAN3 - paginated annotations for multiple annotation types', async function () {
    const client = new Ably.Http({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      useBinaryProtocol: protocol === 'msgpack',
    });

    const channelName = uniqueChannelName('mutable:test-RSAN3-paginated');
    const channel = client.channels.get(channelName);

    // Publish a message
    const publishResult = await channel.publish('multi-annotated', 'content');
    const serial = publishResult.serials[0] as string;

    // Publish multiple annotations
    await channel.annotations.publish(serial, {
      type: 'com.ably.reactions',
      name: 'like',
    });
    await channel.annotations.publish(serial, {
      type: 'com.ably.reactions',
      name: 'heart',
    });

    // Retrieve annotations -- poll until both appear
    const result = await pollUntilSuccess(async () => {
      const r = await channel.annotations.get(serial, null);
      if (r.items.length >= 2) return r;
      return null;
    });

    expect(result.items.length).to.be.at.least(2);

    for (const ann of result.items) {
      expect(ann).to.be.an('object');
      expect(ann.messageSerial).to.equal(serial);
      expect(ann.type).to.equal('com.ably.reactions');
      expect(ann.timestamp).to.be.a('number');
    }
  });
});
