/**
 * Tests for RealtimeChannel.newMessageStream(), RealtimeChannel.adoptMessageStream() and
 * MessageStream: sequence numbers on each write, pipelined writes, repairs
 * after a failed write, and how the stream ends.
 *
 * Source: AITDR-043 (Ably-js client api streaming primitive for sequence
 * numbers), against the server behaviour in AITDR-040.
 */

import { expect } from 'chai';
import { MockWebSocket } from '../uts/mock_websocket';
import { MockHttpClient } from '../uts/mock_http';
import {
  Ably,
  installMockWebSocket,
  installMockHttp,
  restoreAll,
  trackClient,
  flushAsync,
  pollUntil,
} from '../uts/helpers';

const MESSAGE_SERIAL = 'msg-serial-1';

// wire action numbers
const CREATE = 0;
const UPDATE = 1;
const DELETE = 2;
const APPEND = 5;
const PATCH = 6;

function sequenceError(stored: number) {
  return {
    message: `message sequence does not follow the current sequence ${stored}`,
    code: 40901,
    statusCode: 409,
    detail: { sequence: String(stored) },
  };
}

describe('messagestream/message_stream', function () {
  afterEach(function () {
    restoreAll();
  });

  /**
   * Connects a client to a mock server that ACKs each create with
   * MESSAGE_SERIAL, and leaves each mutation for the test to ACK or NACK.
   */
  async function setup(opts?: { createSerial?: string | null; attach?: boolean }) {
    const sent: any[] = [];
    const attaches: any[] = [];
    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg, conn) => {
        if (msg.action === 10) {
          attaches.push(msg);
          conn!.send_to_client({ action: 11, channel: msg.channel, flags: 0 });
        }
        if (msg.action === 15) {
          sent.push(msg);
          if (msg.messages[0].action === CREATE) {
            const serial = opts?.createSerial === undefined ? MESSAGE_SERIAL : opts.createSerial;
            conn!.send_to_client({ action: 1, msgSerial: msg.msgSerial, count: 1, res: [{ serials: [serial] }] });
          }
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({ key: 'appId.keyId:keySecret', autoConnect: false, useBinaryProtocol: false });
    trackClient(client);
    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    const channel = client.channels.get('test-message-stream', { attachOnSubscribe: false });
    if (opts?.attach !== false) {
      await channel.attach();
    }

    const mutations = () => sent.filter((m) => m.messages[0].action !== CREATE);
    const ack = (pm: any) =>
      mock.active_connection!.send_to_client({
        action: 1,
        msgSerial: pm.msgSerial,
        count: 1,
        res: [{ serials: ['version-' + pm.msgSerial] }],
      });
    const nack = (pm: any, error: any) =>
      mock.active_connection!.send_to_client({ action: 2, msgSerial: pm.msgSerial, count: 1, error });
    const waitForMutations = (count: number) => pollUntil(() => mutations().length >= count);

    return { client, channel, sent, attaches, mutations, ack, nack, waitForMutations };
  }

  it('newMessageStream publishes the message and opens a stream on its serial', async function () {
    const { client, channel, sent } = await setup();

    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    expect(stream.serial).to.equal(MESSAGE_SERIAL);
    expect(sent.length).to.equal(1);
    expect(sent[0].messages[0].name).to.equal('ai');
    expect(sent[0].messages[0].data).to.equal('The');
    expect(sent[0].messages[0].version?.sequence).to.be.undefined;
    client.close();
  });

  it('writes to a channel that was never attached', async function () {
    const { client, channel, attaches, mutations, ack, waitForMutations } = await setup({ attach: false });

    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });
    stream.append({ data: ' cat' });
    stream.append({ data: ' sat' });
    const closing = stream.close();
    await waitForMutations(2);
    ack(mutations()[0]);
    ack(mutations()[1]);

    await closing;
    expect(attaches.length).to.equal(0);
    expect(channel.state).to.equal('initialized');
    client.close();
  });

  it('newMessageStream rejects when the connection is closed', async function () {
    const { client, channel } = await setup({ attach: false });
    client.close();
    await new Promise<void>((resolve) => client.connection.once('closed', resolve));

    try {
      await channel.newMessageStream({ name: 'ai', data: 'The' });
      expect.fail('newMessageStream should have rejected');
    } catch (err: any) {
      expect(err.code).to.equal(80017);
    }
  });

  it('stops when the connection closes with writes in flight', async function () {
    const { client, channel, waitForMutations } = await setup({ attach: false });
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    const closing = stream.close();
    await waitForMutations(1);
    client.close();

    try {
      await closing;
      expect.fail('close should have rejected');
    } catch (err: any) {
      expect(err.code).to.equal(80017);
    }
    expect(() => stream.append({ data: ' sat' }))
      .to.throw()
      .with.property('code', 80017);
  });

  it('refuses a stream on an encrypted channel, without publishing', async function () {
    const { client, sent } = await setup();
    const channel = client.channels.get('test-message-stream-encrypted', {
      attachOnSubscribe: false,
      cipher: { key: 'MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=' },
    });

    try {
      await channel.newMessageStream({ name: 'ai', data: 'The' });
      expect.fail('newMessageStream should have rejected');
    } catch (err: any) {
      expect(err.code).to.equal(40000);
    }
    expect(() => channel.adoptMessageStream({ serial: MESSAGE_SERIAL, data: 'The' }))
      .to.throw()
      .with.property('code', 40000);
    expect(sent.length).to.equal(0);
    client.close();
  });

  it('refuses a write once setOptions adds a cipher to the channel', async function () {
    const { client, channel, mutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    await channel.setOptions({ cipher: { key: 'MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=' } });

    expect(() => stream.append({ data: ' cat' }))
      .to.throw()
      .with.property('code', 40000);
    expect(mutations().length).to.equal(0);
    client.close();
  });

  it('newMessageStream rejects when the publish returns no serial', async function () {
    const { client, channel } = await setup({ createSerial: null });

    try {
      await channel.newMessageStream({ name: 'ai', data: 'The' });
      expect.fail('newMessageStream should have rejected');
    } catch (err: any) {
      expect(err.code).to.equal(40000);
    }
    client.close();
  });

  it('sends appends without waiting for ACKs, numbered from 1', async function () {
    const { client, channel, mutations, ack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    expect(stream.append({ data: ' cat' })).to.be.undefined;
    stream.append({ data: ' sat' });
    stream.append({ data: ' down', extras: { headers: { status: 'done' } } });
    await waitForMutations(3);

    const wire = mutations().map((pm) => pm.messages[0]);
    expect(wire.map((m) => m.action)).to.deep.equal([APPEND, APPEND, APPEND]);
    expect(wire.map((m) => m.serial)).to.deep.equal([MESSAGE_SERIAL, MESSAGE_SERIAL, MESSAGE_SERIAL]);
    expect(wire.map((m) => m.data)).to.deep.equal([' cat', ' sat', ' down']);
    expect(wire.map((m) => m.version.sequence)).to.deep.equal([1, 2, 3]);

    let closed = false;
    const closing = stream.close().then(() => {
      closed = true;
    });
    ack(mutations()[0]);
    ack(mutations()[1]);
    await flushAsync();
    expect(closed).to.equal(false);

    ack(mutations()[2]);
    await closing;
    client.close();
  });

  it('passes the operation through with the sequence added', async function () {
    const { client, channel, mutations, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' }, { description: 'token', metadata: { k: 'v' } });
    await waitForMutations(1);

    expect(mutations()[0].messages[0].version).to.deep.equal({
      description: 'token',
      metadata: { k: 'v' },
      sequence: 1,
    });
    client.close();
  });

  it('repairs a failed append with one update holding the full content', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat', extras: { headers: { step: '1' } } });
    stream.append({ data: ' sat' });
    stream.append({ data: ' down' });
    await waitForMutations(3);
    const [first, second, third] = mutations();

    ack(first);
    nack(second, { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    await flushAsync();
    // made while a write is still in flight, so it waits for the repair
    stream.append({ data: ' quietly' });
    await flushAsync();
    expect(mutations().length).to.equal(3);

    nack(third, sequenceError(1));
    await waitForMutations(4);

    const repair = mutations()[3].messages[0];
    expect(repair.action).to.equal(UPDATE);
    expect(repair.serial).to.equal(MESSAGE_SERIAL);
    expect(repair.version.sequence).to.equal(2);
    expect(repair.name).to.equal('ai');
    expect(repair.data).to.equal('The cat sat down quietly');
    expect(repair.extras).to.deep.equal({ headers: { step: '1' } });

    ack(mutations()[3]);
    await flushAsync();
    // the repair carried ' quietly', so it isn't sent again
    expect(mutations().length).to.equal(4);

    stream.append({ data: '.' });
    await waitForMutations(5);
    expect(mutations()[4].messages[0].action).to.equal(APPEND);
    expect(mutations()[4].messages[0].version.sequence).to.equal(3);

    const closing = stream.close();
    ack(mutations()[4]);
    await closing;
    client.close();
  });

  it('sends writes made during a repair after it, numbered on from it', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    await waitForMutations(1);
    nack(mutations()[0], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    await waitForMutations(2);
    // the NACK didn't report the stored sequence, so the repair goes one past the last write sent
    expect(mutations()[1].messages[0].version.sequence).to.equal(2);
    nack(mutations()[1], sequenceError(0));
    await waitForMutations(3);
    expect(mutations()[2].messages[0].version.sequence).to.equal(1);

    stream.append({ data: ' sat' });
    stream.update({ name: 'ai-final' });
    await flushAsync();
    expect(mutations().length).to.equal(3);

    ack(mutations()[2]);
    await waitForMutations(5);
    const held = mutations()
      .slice(3)
      .map((pm) => pm.messages[0]);
    expect(held.map((m) => m.action)).to.deep.equal([APPEND, UPDATE]);
    expect(held.map((m) => m.version.sequence)).to.deep.equal([2, 3]);

    const closing = stream.close();
    ack(mutations()[3]);
    ack(mutations()[4]);
    await closing;
    client.close();
  });

  it('sends the repair again from the stored sequence a 40901 reports', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    // the saved sequence is 4, but the message is at 2
    const stream = channel.adoptMessageStream({ serial: MESSAGE_SERIAL, data: 'The cat', version: { sequence: 4 } });

    stream.append({ data: ' sat' });
    await waitForMutations(1);
    nack(mutations()[0], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    await waitForMutations(2);
    expect(mutations()[1].messages[0].version.sequence).to.equal(6);

    // the repair skips past the message's sequence, so realtime refuses it and reports 2
    nack(mutations()[1], sequenceError(2));
    await waitForMutations(3);
    const repair = mutations()[2].messages[0];
    expect(repair.action).to.equal(UPDATE);
    expect(repair.version.sequence).to.equal(3);
    expect(repair.data).to.equal('The cat sat');

    const closing = stream.close();
    ack(mutations()[2]);
    await closing;
    client.close();
  });

  it('sends a write held during a repair as it was when it was made', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    await waitForMutations(1);
    nack(mutations()[0], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    await waitForMutations(2);
    nack(mutations()[1], sequenceError(0));
    await waitForMutations(3);

    // the retry is in flight, and the caller reuses one object for two appends
    const token: any = { data: ' sat' };
    stream.append(token);
    token.data = ' down';
    stream.append(token);
    ack(mutations()[2]);
    await waitForMutations(5);

    expect(
      mutations()
        .slice(3)
        .map((pm) => pm.messages[0].data),
    ).to.deep.equal([' sat', ' down']);
    client.close();
  });

  it('numbers the repair past the last write sent when the failed write reports no stored sequence', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    stream.append({ data: ' sat' });
    stream.append({ data: ' down' });
    await waitForMutations(3);
    ack(mutations()[0]);
    ack(mutations()[1]);
    nack(mutations()[2], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    await waitForMutations(4);

    const repair = mutations()[3].messages[0];
    expect(repair.version.sequence).to.equal(4);
    expect(repair.data).to.equal('The cat sat down');

    nack(mutations()[3], sequenceError(2));
    await waitForMutations(5);
    expect(mutations()[4].messages[0].version.sequence).to.equal(3);

    ack(mutations()[4]);
    await flushAsync();
    stream.append({ data: '.' });
    await waitForMutations(6);
    expect(mutations()[5].messages[0].version.sequence).to.equal(4);
    client.close();
  });

  it('repairs a write lost after an earlier write applied without an outcome', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    stream.append({ data: ' sat' });
    await waitForMutations(2);
    // frontdoor stopped waiting for ' cat' and NACKed it, though realtime then applied it, and ' sat' was rate limited
    nack(mutations()[0], { message: 'timeout exceeded', code: 50003, statusCode: 503 });
    nack(mutations()[1], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    await waitForMutations(3);

    // a repair at sequence 1 would be acknowledged as a duplicate of ' cat', and ' sat' would be lost
    expect(mutations()[2].messages[0].version.sequence).to.equal(3);
    nack(mutations()[2], sequenceError(1));
    await waitForMutations(4);
    const retry = mutations()[3].messages[0];
    expect(retry.version.sequence).to.equal(2);
    expect(retry.data).to.equal('The cat sat');

    const closing = stream.close();
    ack(mutations()[3]);
    await closing;
    client.close();
  });

  it('repairs from the latest ACK when a write applied though its NACK came back', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    stream.append({ data: ' sat' });
    stream.append({ data: ' down' });
    await waitForMutations(3);
    ack(mutations()[0]);
    // frontdoor stopped waiting for the second append and NACKed it, though realtime then applied it
    nack(mutations()[1], { message: 'timeout exceeded', code: 50003, statusCode: 503 });
    // so the third follows on from it, and applies
    ack(mutations()[2]);
    await waitForMutations(4);

    const repair = mutations()[3].messages[0];
    expect(repair.version.sequence).to.equal(4);
    expect(repair.data).to.equal('The cat sat down');

    ack(mutations()[3]);
    await flushAsync();
    stream.append({ data: '.' });
    await waitForMutations(5);
    expect(mutations()[4].messages[0].version.sequence).to.equal(5);
    client.close();
  });

  // Realtime's stored sequence doesn't go backwards, so it doesn't send these 40901s today. The
  // stream still follows the latest stored sequence it is told, whatever it is.
  it('goes back to an earlier stored sequence that a 40901 reports', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    stream.append({ data: ' sat' });
    stream.append({ data: ' down' });
    await waitForMutations(3);
    ack(mutations()[0]);
    ack(mutations()[1]);
    // realtime reports a stored sequence behind the last ACK
    nack(mutations()[2], sequenceError(1));
    await waitForMutations(4);

    const repair = mutations()[3].messages[0];
    expect(repair.version.sequence).to.equal(2);
    expect(repair.data).to.equal('The cat sat down');

    ack(mutations()[3]);
    await flushAsync();
    stream.append({ data: '.' });
    await waitForMutations(5);
    expect(mutations()[4].messages[0].version.sequence).to.equal(3);
    client.close();
  });

  it('goes back to an earlier stored sequence that a 40901 on a repair reports', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    stream.append({ data: ' sat' });
    stream.append({ data: ' down' });
    await waitForMutations(3);
    ack(mutations()[0]);
    ack(mutations()[1]);
    nack(mutations()[2], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    await waitForMutations(4);
    expect(mutations()[3].messages[0].version.sequence).to.equal(4);

    nack(mutations()[3], sequenceError(1));
    await waitForMutations(5);
    const retry = mutations()[4].messages[0];
    expect(retry.version.sequence).to.equal(2);
    expect(retry.data).to.equal('The cat sat down');

    const closing = stream.close();
    ack(mutations()[4]);
    await closing;
    client.close();
  });

  // Realtime sends detail.sequence as digits, or sends no detail. The other values guard the parse.
  it('treats a 40901 with no detail, or a detail.sequence that is not digits, as reporting no stored sequence', async function () {
    for (const sequence of [undefined, 'not-a-number', '', null]) {
      const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
      const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

      stream.append({ data: ' cat' });
      stream.append({ data: ' sat' });
      await waitForMutations(2);
      ack(mutations()[0]);
      nack(mutations()[1], { ...sequenceError(0), detail: sequence === undefined ? undefined : { sequence } });
      await waitForMutations(3);

      // the repair goes one past the last write sent, so it can't be taken for a duplicate
      expect(mutations()[2].messages[0].version.sequence).to.equal(3);
      client.close();
      restoreAll();
    }
  });

  it('accepts a detail.sequence of 0', async function () {
    const { client, channel, mutations, nack, waitForMutations } = await setup();
    // the saved sequence is 2, but the message is at 0
    const stream = channel.adoptMessageStream({ serial: MESSAGE_SERIAL, data: 'The', version: { sequence: 2 } });

    stream.append({ data: ' cat' });
    await waitForMutations(1);
    nack(mutations()[0], sequenceError(0));
    await waitForMutations(2);

    expect(mutations()[1].messages[0].version.sequence).to.equal(1);
    client.close();
  });

  it('stops when a repair fails, and the next write throws the error', async function () {
    const { client, channel, mutations, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });
    const denied = { message: 'permission denied', code: 40160, statusCode: 401 };

    stream.append({ data: ' cat' });
    const closing = stream.close();
    await waitForMutations(1);
    nack(mutations()[0], denied);
    await waitForMutations(2);
    nack(mutations()[1], denied);

    try {
      await closing;
      expect.fail('close should have rejected');
    } catch (err: any) {
      expect(err.code).to.equal(40160);
    }
    expect(() => stream.append({ data: ' sat' }))
      .to.throw()
      .with.property('code', 40160);
    try {
      await stream.flush();
      expect.fail('flush should have rejected');
    } catch (err: any) {
      expect(err.code).to.equal(40160);
    }
    client.close();
  });

  it('sends an ephemeral append without a sequence and leaves it out of a repair', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' (thinking)', extras: { ephemeral: true } });
    stream.append({ data: ' cat' });
    await waitForMutations(2);
    expect(mutations()[0].messages[0].version?.sequence).to.be.undefined;
    expect(mutations()[1].messages[0].version.sequence).to.equal(1);

    ack(mutations()[0]);
    nack(mutations()[1], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    await waitForMutations(3);
    const repair = mutations()[2].messages[0];
    expect(repair.version.sequence).to.equal(2);
    expect(repair.data).to.equal('The cat');
    expect(repair.extras).to.be.undefined;

    nack(mutations()[2], sequenceError(0));
    await waitForMutations(4);
    expect(mutations()[3].messages[0].version.sequence).to.equal(1);
    const closing = stream.close();
    ack(mutations()[3]);
    await closing;
    client.close();
  });

  it('flush waits for the writes so far and keeps the stream open', async function () {
    const { client, channel, mutations, ack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    const flushing = stream.flush();
    stream.append({ data: ' sat' });
    await waitForMutations(2);

    ack(mutations()[0]);
    // resolves once the writes made before the flush have applied
    await flushing;

    stream.append({ data: ' down' });
    await waitForMutations(3);
    expect(mutations()[2].messages[0].version.sequence).to.equal(3);
    const closing = stream.close();
    ack(mutations()[1]);
    ack(mutations()[2]);
    await closing;
    client.close();
  });

  it('close appends its message last, and returns the same promise when called again', async function () {
    const { client, channel, mutations, ack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    const closing = stream.close({ extras: { headers: { status: 'done' } } });
    await waitForMutations(2);
    const last = mutations()[1].messages[0];
    expect(last.action).to.equal(APPEND);
    expect(last.extras).to.deep.equal({ headers: { status: 'done' } });
    expect(last.version.sequence).to.equal(2);

    expect(stream.close()).to.equal(closing);
    ack(mutations()[0]);
    ack(mutations()[1]);
    await closing;

    expect(() => stream.append({ data: ' sat' }))
      .to.throw()
      .with.property('code', 40000);
    client.close();
  });

  it('abort rejects a pending close, ignores outcomes and refuses writes', async function () {
    const { client, channel, mutations, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    const closing = stream.close();
    await waitForMutations(1);
    stream.abort();

    try {
      await closing;
      expect.fail('close should have rejected');
    } catch (err: any) {
      expect(err.code).to.equal(40000);
    }
    nack(mutations()[0], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    await flushAsync();
    // no repair after an abort
    expect(mutations().length).to.equal(1);
    expect(() => stream.append({ data: ' sat' }))
      .to.throw()
      .with.property('code', 40000);
    client.close();
  });

  it('abort sends its message as an update without a sequence, and does not wait for it', async function () {
    const { client, channel, mutations, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    const closing = stream.close();
    await waitForMutations(1);
    stream.abort({ extras: { headers: { status: 'abort' } } }, { description: 'aborted' });
    await waitForMutations(2);

    const marker = mutations()[1].messages[0];
    expect(marker.action).to.equal(UPDATE);
    expect(marker.serial).to.equal(MESSAGE_SERIAL);
    expect(marker.extras).to.deep.equal({ headers: { status: 'abort' } });
    expect(marker.version).to.deep.equal({ description: 'aborted' });

    // close rejects without either write being ACKed
    try {
      await closing;
      expect.fail('close should have rejected');
    } catch (err: any) {
      expect(err.code).to.equal(40000);
    }

    nack(mutations()[0], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    nack(mutations()[1], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    await flushAsync();
    // no repair, and the failed marker isn't sent again
    expect(mutations().length).to.equal(2);

    stream.abort({ extras: { headers: { status: 'abort' } } });
    await flushAsync();
    // a second abort does nothing
    expect(mutations().length).to.equal(2);
    client.close();
  });

  it('abort sends its message after the stream stopped on an error', async function () {
    const { client, channel, mutations, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });
    const denied = { message: 'permission denied', code: 40160, statusCode: 401 };

    stream.append({ data: ' cat' });
    const closing = stream.close();
    await waitForMutations(1);
    nack(mutations()[0], denied);
    await waitForMutations(2);
    nack(mutations()[1], denied);
    try {
      await closing;
      expect.fail('close should have rejected');
    } catch (err: any) {
      expect(err.code).to.equal(40160);
    }

    stream.abort({ extras: { headers: { status: 'abort' } } });
    await waitForMutations(3);
    const marker = mutations()[2].messages[0];
    expect(marker.action).to.equal(UPDATE);
    expect(marker.version?.sequence).to.be.undefined;
    expect(marker.extras).to.deep.equal({ headers: { status: 'abort' } });

    // the stream still reports the error that stopped it
    expect(() => stream.append({ data: ' sat' }))
      .to.throw()
      .with.property('code', 40160);
    client.close();
  });

  it('delete ends the stream, and a repair sends the delete with the full content', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    stream.delete();
    expect(() => stream.append({ data: ' sat' }))
      .to.throw()
      .with.property('code', 40000);
    await waitForMutations(2);
    expect(mutations()[1].messages[0].action).to.equal(DELETE);
    expect(mutations()[1].messages[0].version.sequence).to.equal(2);

    nack(mutations()[0], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    nack(mutations()[1], sequenceError(0));
    await waitForMutations(3);
    const repair = mutations()[2].messages[0];
    expect(repair.action).to.equal(DELETE);
    expect(repair.version.sequence).to.equal(1);
    // the failed append's text is in the repair, since a deleted message keeps its data
    expect(repair.data).to.equal('The cat');

    const closing = stream.close();
    ack(mutations()[2]);
    await closing;
    client.close();
  });

  it('message holds every write, with the stored sequence, once flush resolves', async function () {
    const { client, channel, mutations, ack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });
    expect(stream.message).to.deep.equal({
      serial: MESSAGE_SERIAL,
      name: 'ai',
      data: 'The',
      extras: undefined,
      version: { sequence: 0 },
    });

    stream.append({ data: ' cat', extras: { headers: { step: '1' } } });
    stream.append({ data: ' sat' });
    stream.append({ data: '…', extras: { ephemeral: true } });
    const flushing = stream.flush();
    await waitForMutations(3);
    ack(mutations()[0]);
    ack(mutations()[1]);
    ack(mutations()[2]);
    await flushing;

    // the ephemeral write is left out
    expect(stream.message).to.deep.equal({
      serial: MESSAGE_SERIAL,
      name: 'ai',
      data: 'The cat sat',
      extras: { headers: { step: '1' } },
      version: { sequence: 2 },
    });
    client.close();
  });

  it('does not let an ephemeral write that fails to send confirm an earlier write', async function () {
    const { client, channel, mutations, ack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    // a number can't be encoded, so this write fails before it is sent
    stream.append({ data: 42 as any, extras: { ephemeral: true } });
    let flushed = false;
    const flushing = stream.flush().then(() => {
      flushed = true;
    });
    await waitForMutations(1);
    await flushAsync();

    expect(mutations().length).to.equal(1);
    expect(flushed).to.equal(false);

    ack(mutations()[0]);
    await flushing;
    expect(stream.message.data).to.equal('The cat');
    expect(stream.message.version).to.deep.equal({ sequence: 1 });
    client.close();
  });

  it('repairs an earlier write that fails after an ephemeral write failed to send', async function () {
    const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    stream.append({ data: ' cat' });
    stream.append({ data: 42 as any, extras: { ephemeral: true } });
    const flushing = stream.flush();
    await waitForMutations(1);
    await flushAsync();

    nack(mutations()[0], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
    await waitForMutations(2);
    const repair = mutations()[1].messages[0];
    expect(repair.action).to.equal(UPDATE);
    expect(repair.version.sequence).to.equal(2);
    expect(repair.data).to.equal('The cat');

    nack(mutations()[1], sequenceError(0));
    await waitForMutations(3);
    expect(mutations()[2].messages[0].version.sequence).to.equal(1);
    ack(mutations()[2]);
    await flushing;
    expect(stream.message.data).to.equal('The cat');
    client.close();
  });

  it('ends the stream when close refuses its final message, and rejects once earlier writes settle', async function () {
    const { client, channel, mutations, ack, waitForMutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });
    let finished = false;
    (stream as any).finished.then(() => (finished = true));

    stream.append({ data: ' cat' });
    const closing = stream.close({ data: new Uint8Array([1]) });
    closing.catch(() => {});

    expect(stream.close()).to.equal(closing);
    expect(() => stream.append({ data: ' sat' }))
      .to.throw()
      .with.property('code', 40000);
    await waitForMutations(1);
    await flushAsync();
    expect(finished).to.equal(false);

    ack(mutations()[0]);
    try {
      await closing;
      expect.fail('close should have rejected');
    } catch (err: any) {
      expect(err.code).to.equal(40003);
    }
    await flushAsync();
    expect(finished).to.equal(true);
    // the refused message is never sent
    expect(mutations().length).to.equal(1);
    client.close();
  });

  it('refuses an append whose data type does not match the message data', async function () {
    const { client, channel, mutations } = await setup();
    const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

    expect(() => stream.append({ data: new Uint8Array([1, 2]) }))
      .to.throw()
      .with.property('code', 40003);
    await flushAsync();
    expect(mutations().length).to.equal(0);
    client.close();
  });

  describe('patch', function () {
    // a fresh object each time, so a test that compares against it can catch a change made in place
    const response = () => ({ content: [{ type: 'text', text: 'The' }] });

    it('sends a patch numbered in sequence with the other writes, and applies it to the message', async function () {
      const { client, channel, mutations, ack, waitForMutations } = await setup();
      const data = response();
      const stream = await channel.newMessageStream({ name: 'ai', data });

      stream.append({ extras: { headers: { step: '1' } } } as any);
      expect(
        stream.patch(
          {
            patches: {
              data: [
                { op: 'append', path: '/content/0/text', data: ' cat' },
                { op: 'set', path: '/content/-', data: { type: 'tool', name: 'weather' } },
              ],
              extras: { headers: [{ op: 'set', key: 'status', value: 'streaming' }] },
            },
          },
          { description: 'token' },
        ),
      ).to.be.undefined;
      const flushing = stream.flush();
      await waitForMutations(2);

      const wire = mutations()[1].messages[0];
      expect(wire.action).to.equal(PATCH);
      expect(wire.serial).to.equal(MESSAGE_SERIAL);
      expect(wire.version).to.deep.equal({ description: 'token', sequence: 2 });
      expect(wire.patches.data).to.deep.equal([
        { op: 'append', path: '/content/0/text', data: ' cat' },
        { op: 'set', path: '/content/-', data: '{"type":"tool","name":"weather"}', encoding: 'json' },
      ]);
      expect(wire.patches.extras).to.deep.equal({ headers: [{ op: 'set', key: 'status', value: 'streaming' }] });

      ack(mutations()[0]);
      ack(mutations()[1]);
      await flushing;
      expect(stream.message).to.deep.equal({
        serial: MESSAGE_SERIAL,
        name: 'ai',
        data: {
          content: [
            { type: 'text', text: 'The cat' },
            { type: 'tool', name: 'weather' },
          ],
        },
        extras: { headers: { step: '1', status: 'streaming' } },
        version: { sequence: 2 },
      });
      // the patch copies what it changes, so the message passed to newMessageStream is left as it was
      expect(data).to.deep.equal(response());
      client.close();
    });

    it('repairs a failed patch with one update holding the patched content', async function () {
      const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
      const stream = await channel.newMessageStream({ name: 'ai', data: response() });

      stream.patch({ patches: { data: [{ op: 'append', path: '/content/0/text', data: ' cat' }] } });
      stream.patch({ patches: { extras: { headers: [{ op: 'set', key: 'status', value: 'done' }] } } });
      await waitForMutations(2);
      nack(mutations()[0], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
      nack(mutations()[1], sequenceError(0));
      await waitForMutations(3);

      const repair = mutations()[2].messages[0];
      expect(repair.action).to.equal(UPDATE);
      expect(repair.version.sequence).to.equal(1);
      expect(repair.name).to.equal('ai');
      expect(repair.encoding).to.equal('json');
      expect(JSON.parse(repair.data)).to.deep.equal({ content: [{ type: 'text', text: 'The cat' }] });
      expect(repair.extras).to.deep.equal({ headers: { status: 'done' } });
      expect(repair.patches).to.be.undefined;

      const closing = stream.close();
      ack(mutations()[2]);
      await closing;
      client.close();
    });

    it('throws 40013 and sends nothing for a patch that cannot apply to the content', async function () {
      const { client, channel, mutations, waitForMutations } = await setup();
      const stream = await channel.newMessageStream({ name: 'ai', data: response() });

      for (const patches of [
        { data: [{ op: 'append' as const, path: '/content/1/text', data: ' cat' }] },
        { data: [{ op: 'append' as const, path: '/content/0', data: ' cat' }] },
        { extras: { headers: [{ op: 'remove' as const, key: 'status' }] } },
      ]) {
        let err: any;
        try {
          stream.patch({ patches });
        } catch (e) {
          err = e;
        }
        expect(err?.code).to.equal(40013);
        expect(err.statusCode).to.equal(400);
        expect(err.message).to.match(/^Unable to patch stream; /);
        expect(err.remediation).to.be.a('string');
      }

      // a later operation in the patch fails, so the earlier one isn't applied either
      expect(() =>
        stream.patch({
          patches: {
            data: [
              { op: 'append', path: '/content/0/text', data: ' cat' },
              { op: 'remove', path: '/missing' },
            ],
          },
        }),
      )
        .to.throw()
        .with.property('code', 40013);
      await flushAsync();
      expect(mutations().length).to.equal(0);
      expect(stream.message.data).to.deep.equal(response());

      stream.append({ name: 'ai-2' });
      await waitForMutations(1);
      expect(mutations()[0].messages[0].version.sequence).to.equal(1);
      client.close();
    });

    it('throws 40013 and sends nothing for a patch on data that is not JSON', async function () {
      const { client, channel, mutations } = await setup();
      const stream = await channel.newMessageStream({ name: 'ai', data: 'The' });

      expect(() => stream.patch({ patches: { data: [{ op: 'set', path: '/text', data: 'The cat' }] } }))
        .to.throw()
        .with.property('code', 40013);
      await flushAsync();
      expect(mutations().length).to.equal(0);
      expect(stream.message.data).to.equal('The');
      client.close();
    });

    it('throws 40013 and sends nothing for an operation that cannot be sent', async function () {
      const { client, channel, mutations } = await setup();
      const stream = await channel.newMessageStream({ name: 'ai', data: response() });

      for (const op of [
        { op: 'set', path: '/count', data: BigInt(1) },
        { op: 'set', path: '/count' },
        { op: 'remove', path: '/content', data: 'x' },
        { op: 'append', path: '/content/0/text', data: 1 },
        { op: 'set', path: '/count', data: '1', encoding: 'base64' },
        { op: 'set', path: '/count', data: new Uint8Array([1]) },
      ]) {
        expect(() => stream.patch({ patches: { data: [op as any] } }))
          .to.throw()
          .with.property('code', 40013);
      }
      await flushAsync();
      expect(mutations().length).to.equal(0);
      expect(stream.message.data).to.deep.equal(response());
      client.close();
    });

    it('sends an ephemeral patch without a sequence or applying it, and still checks it can be sent', async function () {
      const { client, channel, mutations, ack, waitForMutations } = await setup();
      const stream = await channel.newMessageStream({ name: 'ai', data: response() });

      // the path doesn't exist, but an ephemeral patch isn't applied to the content, so it is sent
      stream.patch({
        patches: { data: [{ op: 'set', path: '/thinking/text', data: '…' }] },
        extras: { ephemeral: true },
      });
      expect(() => stream.patch({ patches: { data: [{ op: 'set', path: '/thinking' }] }, extras: { ephemeral: true } }))
        .to.throw()
        .with.property('code', 40013);
      stream.patch({ patches: { data: [{ op: 'append', path: '/content/0/text', data: ' cat' }] } });
      const flushing = stream.flush();
      await waitForMutations(2);

      expect(mutations()[0].messages[0].action).to.equal(PATCH);
      expect(mutations()[0].messages[0].version?.sequence).to.be.undefined;
      expect(mutations()[1].messages[0].version.sequence).to.equal(1);
      ack(mutations()[0]);
      ack(mutations()[1]);
      await flushing;
      expect(stream.message.data).to.deep.equal({ content: [{ type: 'text', text: 'The cat' }] });
      client.close();
    });

    it('sends the patch as it was when it was made, though the caller changes it afterwards', async function () {
      const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
      const stream = await channel.newMessageStream({ name: 'ai', data: response() });

      stream.append({ name: 'ai-1' });
      await waitForMutations(1);
      nack(mutations()[0], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
      await waitForMutations(2);

      // made during the repair, so it is held and sent after it
      const value = { type: 'tool', name: 'weather' };
      // encodePatches returns an append, or a set of a string, as it is, so only the stream's copy protects these
      const append = { op: 'append' as const, path: '/content/0/text', data: ' cat' };
      const set = { op: 'set' as const, path: '/content/0/type', data: 'text' };
      const patches = {
        data: [append, set, { op: 'set' as const, path: '/content/-', data: value }],
        extras: { headers: [{ op: 'set' as const, key: 'status', value: 'tool' }] },
      };
      stream.patch({ patches });
      append.data = ' dog';
      append.path = '/changed';
      set.data = 'changed';
      value.name = 'changed';
      patches.data.push({ op: 'set', path: '/extra', data: value });
      patches.extras.headers[0].value = 'changed';

      ack(mutations()[1]);
      await waitForMutations(3);
      const held = mutations()[2].messages[0];
      expect(held.action).to.equal(PATCH);
      expect(held.version.sequence).to.equal(3);
      expect(held.patches.data).to.deep.equal([
        { op: 'append', path: '/content/0/text', data: ' cat' },
        { op: 'set', path: '/content/0/type', data: 'text' },
        { op: 'set', path: '/content/-', data: '{"type":"tool","name":"weather"}', encoding: 'json' },
      ]);
      expect(held.patches.extras).to.deep.equal({ headers: [{ op: 'set', key: 'status', value: 'tool' }] });

      const closing = stream.close();
      ack(mutations()[2]);
      await closing;
      expect(stream.message.data).to.deep.equal({
        content: [
          { type: 'text', text: 'The cat' },
          { type: 'tool', name: 'weather' },
        ],
      });
      client.close();
    });

    it('sends a patch with no operations as it is, and repairs when realtime refuses it', async function () {
      const { client, channel, mutations, ack, nack, waitForMutations } = await setup();
      const stream = await channel.newMessageStream({ name: 'ai', data: response() });
      const empty = {
        message: 'a message.patch requires at least one patch operation in patches',
        code: 40000,
        statusCode: 400,
      };

      stream.patch({});
      stream.patch({ patches: {} });
      await waitForMutations(2);
      expect(mutations().map((pm) => pm.messages[0].action)).to.deep.equal([PATCH, PATCH]);
      expect(mutations().map((pm) => pm.messages[0].version.sequence)).to.deep.equal([1, 2]);

      nack(mutations()[0], empty);
      nack(mutations()[1], empty);
      await waitForMutations(3);
      // the NACKs didn't report the stored sequence, so the repair goes one past the last write sent
      const repair = mutations()[2].messages[0];
      expect(repair.action).to.equal(UPDATE);
      expect(repair.version.sequence).to.equal(3);
      expect(JSON.parse(repair.data)).to.deep.equal(response());

      nack(mutations()[2], sequenceError(0));
      await waitForMutations(4);
      expect(mutations()[3].messages[0].version.sequence).to.equal(1);
      const closing = stream.close();
      ack(mutations()[3]);
      await closing;
      expect(stream.message.data).to.deep.equal(response());
      expect(stream.message.version).to.deep.equal({ sequence: 1 });
      client.close();
    });

    it('sends name, data and extras alongside the patches, and leaves them out of the content', async function () {
      const { client, channel, mutations, ack, waitForMutations } = await setup();
      const stream = await channel.newMessageStream({ name: 'ai', data: response() });

      stream.patch({
        name: 'other',
        data: 'other',
        extras: { headers: { other: 'x' } },
        patches: { data: [{ op: 'append', path: '/content/0/text', data: ' cat' }] },
      });
      const flushing = stream.flush();
      await waitForMutations(1);
      const wire = mutations()[0].messages[0];
      expect(wire.name).to.equal('other');
      expect(wire.data).to.equal('other');
      expect(wire.extras).to.deep.equal({ headers: { other: 'x' } });

      ack(mutations()[0]);
      await flushing;
      expect(stream.message.name).to.equal('ai');
      expect(stream.message.data).to.deep.equal({ content: [{ type: 'text', text: 'The cat' }] });
      expect(stream.message.extras).to.be.undefined;
      client.close();
    });

    it('refuses a patch on a stream stopped by an error, and once the channel has a cipher', async function () {
      const { client, channel, mutations, nack, waitForMutations } = await setup();
      const patch = { patches: { data: [{ op: 'append' as const, path: '/content/0/text', data: ' cat' }] } };
      const denied = { message: 'permission denied', code: 40160, statusCode: 401 };

      const stopped = await channel.newMessageStream({ name: 'ai', data: response() });
      stopped.patch(patch);
      const closing = stopped.close();
      closing.catch(() => {});
      await waitForMutations(1);
      nack(mutations()[0], denied);
      await waitForMutations(2);
      nack(mutations()[1], denied);
      try {
        await closing;
        expect.fail('close should have rejected');
      } catch (err: any) {
        expect(err.code).to.equal(40160);
      }
      expect(() => stopped.patch(patch))
        .to.throw()
        .with.property('code', 40160);

      const encrypted = channel.adoptMessageStream({ serial: MESSAGE_SERIAL, data: response() });
      await channel.setOptions({ cipher: { key: 'MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=' } });
      expect(() => encrypted.patch(patch))
        .to.throw()
        .with.property('code', 40000);
      await flushAsync();
      expect(mutations().length).to.equal(2);
      expect(encrypted.message.data).to.deep.equal(response());
      client.close();
    });

    it('refuses a patch once the stream has deleted its message, closed or aborted', async function () {
      const { client, channel } = await setup();
      const patch = { patches: { data: [{ op: 'append' as const, path: '/content/0/text', data: ' cat' }] } };

      const deleted = channel.adoptMessageStream({ serial: MESSAGE_SERIAL, data: response() });
      deleted.delete();
      expect(() => deleted.patch(patch))
        .to.throw()
        .with.property('code', 40000);

      const closed = channel.adoptMessageStream({ serial: MESSAGE_SERIAL, data: response() });
      closed.close().catch(() => {});
      expect(() => closed.patch(patch))
        .to.throw()
        .with.property('code', 40000);

      const aborted = channel.adoptMessageStream({ serial: MESSAGE_SERIAL, data: response() });
      aborted.abort();
      expect(() => aborted.patch(patch))
        .to.throw()
        .with.property('code', 40000);
      client.close();
    });
  });

  describe('adoptMessageStream', function () {
    it('carries on from a message, and makes no request', async function () {
      const httpMock = new MockHttpClient({
        onConnectionAttempt: (conn) => conn.respond_with_success(),
        onRequest: (req) => req.respond_with(500, {}),
      });
      installMockHttp(httpMock);
      const { client, channel, mutations, nack, waitForMutations } = await setup();

      const stream = channel.adoptMessageStream({
        serial: MESSAGE_SERIAL,
        name: 'ai',
        data: 'The cat',
        extras: { headers: { step: '1' } },
        version: { serial: 'version-9', sequence: 4 },
      });

      expect(stream.serial).to.equal(MESSAGE_SERIAL);
      expect(httpMock.captured_requests.length).to.equal(0);
      stream.append({ data: ' sat' });
      await waitForMutations(1);
      expect(mutations()[0].messages[0].version.sequence).to.equal(5);

      nack(mutations()[0], { message: 'rate limit exceeded', code: 42910, statusCode: 429 });
      await waitForMutations(2);
      const repair = mutations()[1].messages[0];
      // the NACK didn't report the stored sequence, so the repair goes one past the last write sent
      expect(repair.version.sequence).to.equal(6);
      expect(repair.name).to.equal('ai');
      expect(repair.data).to.equal('The cat sat');
      expect(repair.extras).to.deep.equal({ headers: { step: '1' } });
      client.close();
    });

    it('treats a message with no version.sequence as sequence 0', async function () {
      const { client, channel, mutations, waitForMutations } = await setup();

      const stream = channel.adoptMessageStream({ serial: MESSAGE_SERIAL, data: 'The cat' });
      stream.append({ data: ' sat' });
      await waitForMutations(1);
      expect(mutations()[0].messages[0].version.sequence).to.equal(1);
      client.close();
    });

    it('throws 40003 on a message without a serial or with an invalid sequence', async function () {
      const { client, channel } = await setup();

      expect(() => channel.adoptMessageStream({ data: 'The cat', version: { sequence: 4 } }))
        .to.throw()
        .with.property('code', 40003);
      expect(() => channel.adoptMessageStream({ serial: MESSAGE_SERIAL, version: { sequence: -1 } }))
        .to.throw()
        .with.property('code', 40003);
      client.close();
    });
  });
});
