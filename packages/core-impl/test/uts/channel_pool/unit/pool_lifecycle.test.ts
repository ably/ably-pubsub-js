/**
 * UTS: Realtime Channel Pool Lifecycle Tests
 *
 * Spec points: RCP3, RCP4a, RCP5, RCP6, RCP13
 * Source: uts/channel_pool/unit/pool_lifecycle.md
 *
 * Timers: the pool's failed-client reconnect uses the global setTimeout, which the suite's fake clock
 * (it patches Platform.Config) does not reach. Tests that the UTS writes with enable_fake_timers() and
 * ADVANCE_TIME(failedRetryTimeout) use a short real failedRetryTimeout and pollUntil instead, the
 * "short timeouts" fallback of docs/writing-test-specs.md (Timer Mocking).
 */

import { expect } from 'chai';
import { MockWebSocket } from '../../mock_websocket';
import { installMockWebSocket, restoreAll, trackClient, flushAsync, pollUntil } from '../../helpers';
import { createRealtimeChannelPool, createRealtimeClient } from '../../../../../server/src/index';
import {
  setupPool,
  clientsFor,
  attemptsOf,
  failClient,
  releaseHeld,
  releaseAcks,
  expectRejection,
  expectThrow,
  ERROR,
  FATAL_ERROR,
  pendingReconnects,
} from '../helpers/pool_harness';

describe('uts/channel_pool/unit/pool_lifecycle', function () {
  afterEach(function () {
    restoreAll();
  });

  // UTS: channel_pool/unit/RCP13a/default-size-0
  it('RCP13a - default size is 4', async function () {
    const harness = setupPool();
    await harness.pool.open();
    expect(harness.clients).to.have.length(4);
  });

  // UTS: channel_pool/unit/RCP13a1/invalid-options-0
  it('RCP13a1, RCP13b1 - invalid options are rejected at construction with 40003', function () {
    const cases = [
      { size: 0 },
      { size: -1 },
      { size: 1.5 },
      { failedRetryTimeout: -1 },
      { failedRetryTimeout: NaN },
      { failedRetryTimeout: Infinity },
    ];
    for (const options of cases) {
      const err = expectThrow(() => createRealtimeChannelPool({ key: 'appId.keyId:keySecret' }, options));
      expect(err.code, JSON.stringify(options)).to.equal(40003);
      expect(err.statusCode, JSON.stringify(options)).to.equal(400);
    }
  });

  // UTS: channel_pool/unit/RCP3d/no-connection-before-open-0
  it('RCP3d - creating the pool opens no connection', async function () {
    const harness = setupPool({ size: 2 });
    await flushAsync();
    expect(harness.clients).to.have.length(0);
    expect(harness.attempts).to.have.length(0);
  });

  // UTS: channel_pool/unit/RCP5c/open-connects-every-client-0
  it('RCP5c, RCP5g - open creates and connects every client', async function () {
    const harness = setupPool({ size: 3 });
    await harness.pool.open();
    expect(harness.clients).to.have.length(3);
    expect(harness.clients.map((c) => c.connection.state)).to.deep.equal(['connected', 'connected', 'connected']);
    expect([...harness.attempts].sort()).to.deep.equal([0, 1, 2]);
  });

  // UTS: channel_pool/unit/RCP5a/open-idempotent-0
  it('RCP5a - a second open returns the outcome of the first', async function () {
    const harness = setupPool({ size: 2 });
    const first = harness.pool.open();
    const second = harness.pool.open();
    await first;
    await second;
    expect(second).to.equal(first);
    expect(harness.clients).to.have.length(2);
    expect(harness.attempts).to.have.length(2);
  });

  // UTS: channel_pool/unit/RCP5g/open-with-disconnected-client-0
  it('RCP5g - open succeeds while a client cannot connect yet', async function () {
    const harness = setupPool({ size: 2 });
    harness.refuse.add(1);
    await harness.pool.open();
    expect(harness.clients[0].connection.state).to.equal('connected');
    expect(harness.clients[1].connection.state).to.equal('disconnected');
  });

  // UTS: channel_pool/unit/RCP5f/open-fails-on-failed-client-0
  it("RCP5f - open fails with a failed client's errorReason and closes the pool", async function () {
    const harness = setupPool({ size: 2 });
    harness.reject.add(1);

    const error = await expectRejection(harness.pool.open());
    const publishError = await expectRejection(harness.pool.get('chat').publish('e', 'd'));

    expect(error.code).to.equal(40101);
    expect(error.statusCode).to.equal(401);
    expect(harness.clients[0].connection.state).to.equal('closed');
    expect(publishError.code).to.equal(80017);
  });

  // UTS: channel_pool/unit/RCP5f/lowest-index-error-1
  it('RCP5f - open fails with the errorReason of the lowest-indexed failed client', async function () {
    const harness = setupPool({ size: 3 });
    harness.hold.add(1);
    harness.hold.add(2);

    const opening = harness.pool.open();
    await pollUntil(() => harness.held.has(1) && harness.held.has(2));
    harness.held.get(2)!.respond_with_error({
      action: ERROR,
      error: { code: 40102, statusCode: 401, message: 'Incompatible credentials' },
    });
    harness.held.get(1)!.respond_with_error({ action: ERROR, error: FATAL_ERROR });
    const error = await expectRejection(opening);

    expect(error.code).to.equal(40101);
  });

  // UTS: channel_pool/unit/RCP5e/close-while-opening-0
  it('RCP5e - close while opening makes open fail with 80017', async function () {
    const harness = setupPool({ size: 1 });
    harness.hold.add(0);

    const opening = harness.pool.open();
    await pollUntil(() => harness.held.has(0));
    await harness.pool.close();
    const error = await expectRejection(opening);

    expect(error.code).to.equal(80017);
    expect(error.statusCode).to.equal(400);
    expect(harness.clients[0].connection.state).to.equal('closed');
  });

  // UTS: channel_pool/unit/RCP5b/no-reopen-0
  it('RCP5b, RCP6g - a closed pool cannot be reopened', async function () {
    const harness = setupPool({ size: 1 });
    await harness.pool.close();
    const error = await expectRejection(harness.pool.open());

    expect(error.code).to.equal(80017);
    expect(error.statusCode).to.equal(400);
    expect(harness.clients).to.have.length(0);
    expect(harness.attempts).to.have.length(0);
  });

  // UTS: channel_pool/unit/RCP5h/failed-during-opening-reconnected-0
  it('RCP5h - a client that fails while the pool is opening is reconnected once it opens', async function () {
    const harness = setupPool({ size: 2, failedRetryTimeout: 50 });
    harness.hold.add(1);

    const opening = harness.pool.open();
    await pollUntil(() => harness.clients[0]?.connection.state === 'connected');
    await pollUntil(() => harness.held.has(1));
    await failClient(harness, 0);
    harness.reject.delete(0);
    releaseHeld(harness, 1);
    await opening;

    const attemptsWhenOpen = attemptsOf(harness, 0);
    await pollUntil(() => harness.clients[0].connection.state === 'connected');
    expect(attemptsOf(harness, 0)).to.equal(attemptsWhenOpen + 1);
  });

  // UTS: channel_pool/unit/RCP6d/close-waits-for-in-flight-0
  it('RCP6d, RCP6e, RCP6f - close waits for operations in flight, then closes every client', async function () {
    const harness = setupPool({ size: 2 });
    await harness.pool.open();
    harness.holdAcks = true;

    const published = harness.pool.get('chat').publish('e', 'd');
    await pollUntil(() => clientsFor(harness, 'chat').length === 1);
    let closed = false;
    const closing = harness.pool.close().then(() => (closed = true));
    await flushAsync();

    expect(closed).to.equal(false);
    expect(harness.clients.map((c) => c.connection.state)).to.deep.equal(['connected', 'connected']);

    releaseAcks(harness);
    await published;
    await closing;

    expect(harness.clients.map((c) => c.connection.state)).to.deep.equal(['closed', 'closed']);
  });

  // UTS: channel_pool/unit/RCP6b/operation-after-close-0
  it('RCP6b - operations called once close has been called fail with 80017', async function () {
    const harness = setupPool({ size: 1 });
    await harness.pool.open();
    const channel = harness.pool.get('chat');

    const closing = harness.pool.close();
    const error = await expectRejection(channel.publish('e', 'd'));
    await closing;

    expect(error.code).to.equal(80017);
    expect(error.statusCode).to.equal(400);
    expect(clientsFor(harness, 'chat')).to.deep.equal([]);
  });

  // UTS: channel_pool/unit/RCP6a/close-idempotent-0
  it('RCP6a - a second close returns the outcome of the first', async function () {
    const harness = setupPool({ size: 1 });
    await harness.pool.open();
    const first = harness.pool.close();
    const second = harness.pool.close();
    await first;
    await second;
    expect(second).to.equal(first);
    expect(harness.clients[0].connection.state).to.equal('closed');
  });

  // UTS: channel_pool/unit/RCP6c/close-cancels-reconnect-0
  it('RCP6c - close cancels scheduled reconnects', async function () {
    const harness = setupPool({ size: 1, failedRetryTimeout: 30 });
    await harness.pool.open();
    await failClient(harness, 0);

    const pendingBeforeClose = pendingReconnects(harness);
    const attempts = harness.attempts.length;
    await harness.pool.close();
    const pendingAfterClose = pendingReconnects(harness);
    // ADVANCE_TIME(5000) in the UTS: wait out the short failedRetryTimeout several times over.
    await new Promise((resolve) => setTimeout(resolve, 150));
    await flushAsync();

    expect(pendingBeforeClose).to.equal(1);
    expect(pendingAfterClose).to.equal(0);
    expect(harness.attempts.length).to.equal(attempts);
  });

  // UTS: channel_pool/unit/RCP4a/methods-bound-0
  it('RCP4a - get, open and close are bound to the pool', async function () {
    const harness = setupPool({ size: 1 });
    const { get, open, close } = harness.pool;

    await open();
    await get('chat').publish('e', 'd');
    await close();

    expect(clientsFor(harness, 'chat')).to.deep.equal([0]);
    expect(harness.clients[0].connection.state).to.equal('closed');
  });

  // UTS: channel_pool/unit/RCP5c1/clients-as-standalone-0
  it('RCP3, RCP5c1 - the public factory creates its clients as standalone clients', async function () {
    const urls: URL[] = [];
    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        urls.push(conn.url);
        conn.respond_with_connected();
      },
    });
    installMockWebSocket(mock.constructorFn);
    const options = { key: 'appId.keyId:keySecret', useBinaryProtocol: false, autoConnect: false };
    const optionsBefore = { ...options };

    // The standalone client of @ably/pubsub-server, the package that provides the pool.
    const standalone = createRealtimeClient(options);
    trackClient(standalone);
    standalone.connect();
    await pollUntil(() => standalone.connection.state === 'connected');
    const standaloneAgent = urls[0].searchParams.get('agent');
    standalone.close();

    const pool = createRealtimeChannelPool(options, { size: 2 });
    await pool.open();
    await pool.close();

    expect(urls).to.have.length(3);
    expect(urls[1].searchParams.get('agent')).to.equal(standaloneAgent);
    expect(urls[2].searchParams.get('agent')).to.equal(standaloneAgent);
    expect(options).to.deep.equal(optionsBefore);
  });
});
