/**
 * UTS Integration: Realtime Channel Pool Tests
 *
 * Spec points: RCP5f, RCP8b, RCP8f, RCP9a
 * Source: uts/channel_pool/integration/channel_pool_test.md
 *
 * The pool is built with the public factory of @ably/pubsub-server. Its clients are not tracked by
 * the sandbox helpers, so each test closes its pool itself.
 */

import { expect } from 'chai';
import {
  Ably,
  SANDBOX_ENDPOINT,
  setupSandbox,
  teardownSandbox,
  getApiKey,
  getKeyParts,
  trackClient,
  connectAndWait,
  uniqueChannelName,
  pollUntil,
  pollUntilSuccess,
} from '../../realtime/integration/sandbox';
import { describeEachProtocol } from '../../helpers/protocol_variants';
import { createRealtimeChannelPool } from '../../../../../server/src/index';

async function expectRejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  expect.fail('Expected the promise to reject');
}

describeEachProtocol('uts/channel_pool/integration/channel_pool', function (protocol) {
  this.timeout(60000);

  before(async function () {
    await setupSandbox();
  });

  after(async function () {
    await teardownSandbox();
  });

  function createPool() {
    return createRealtimeChannelPool(
      { key: getApiKey(), endpoint: SANDBOX_ENDPOINT, useBinaryProtocol: protocol === 'msgpack' },
      { size: 2 },
    );
  }

  // UTS: channel_pool/integration/RCP9a/ordered-transient-publish-0
  it('RCP9a, RCP8f - handles on one name publish in order without attaching', async function () {
    const channelName = uniqueChannelName('pool-order');
    const pool = createPool();
    await pool.open();

    const subscriber = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: protocol === 'msgpack',
    });
    trackClient(subscriber);
    await connectAndWait(subscriber);
    const received: any[] = [];
    await subscriber.channels.get(channelName).subscribe((msg: any) => received.push(msg.data));

    try {
      const first = pool.get(channelName);
      const second = pool.get(channelName);
      const published: Promise<unknown>[] = [];
      for (let i = 0; i < 10; i++) {
        published.push((i % 2 === 0 ? first : second).publish('chunk', `m${i}`));
      }
      await Promise.all(published);
      await pollUntil(() => received.length === 10, { interval: 100 });
      first.release();
      second.release();
    } finally {
      await pool.close();
    }

    expect(received).to.deep.equal(['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9']);
  });

  // UTS: channel_pool/integration/RCP8b/mutate-and-read-back-0
  it('RCP8b - a handle mutates and reads back a message', async function () {
    const channelName = uniqueChannelName('mutable:pool-mutate');
    const pool = createPool();
    await pool.open();

    let serial: string;
    let message: any;
    try {
      const channel = pool.get(channelName);
      const result = await channel.publish('reply', 'Hel');
      serial = result.serials[0]!;
      await channel.appendMessage({ serial, data: 'lo' } as any);
      const update = await channel.updateMessage({ serial, data: 'Hello world' } as any);
      message = await pollUntilSuccess(async () => {
        const m = await channel.getMessage(serial);
        return m.version?.serial === update.versionSerial ? m : null;
      });
      channel.release();
    } finally {
      await pool.close();
    }

    expect(serial).to.be.a('string');
    expect(message.serial).to.equal(serial);
    expect(message.data).to.equal('Hello world');
    expect(message.action).to.equal('message.update');
  });

  // UTS: channel_pool/integration/RCP5f/invalid-key-0
  it('RCP5f - open fails with the service error for invalid credentials', async function () {
    const { keyName } = getKeyParts(getApiKey());
    const pool = createRealtimeChannelPool(
      // logLevel 0: the clients' expected failures would otherwise be written to the console.
      {
        key: `${keyName}:invalid-secret`,
        endpoint: SANDBOX_ENDPOINT,
        useBinaryProtocol: protocol === 'msgpack',
        logLevel: 0,
      },
      { size: 2 },
    );

    const error = await expectRejection(pool.open());
    const publishError = await expectRejection(pool.get(uniqueChannelName('pool-invalid')).publish('e', 'd'));

    expect(error.statusCode).to.equal(401);
    expect(error.code).to.be.within(40100, 40199);
    expect(publishError.code).to.equal(80017);
  });
});
