/**
 * UTS: Realtime Channel Pool Client Resolution Tests
 *
 * Spec points: RCP9, RCP10
 * Source: uts/channel_pool/unit/client_resolution.md
 *
 * Timers: the pool's failed-client reconnect uses the global setTimeout, which the suite's fake clock
 * (it patches Platform.Config) does not reach. The RCP10 tests use a short real failedRetryTimeout
 * and pollUntil instead of enable_fake_timers() and ADVANCE_TIME, the "short timeouts" fallback of
 * docs/writing-test-specs.md (Timer Mocking). The UTS's check that nothing happens before the
 * timeout (ADVANCE_TIME(999)) becomes a check that nothing happens before the timer can have fired.
 */

import { expect } from 'chai';
import { MockHttpClient } from '../../mock_http';
import { installMockHttp, restoreAll, flushAsync, pollUntil } from '../../helpers';
import {
  setupPool,
  clientsFor,
  attemptsOf,
  disconnectClient,
  failClient,
  reconnectClient,
  hasChannel,
  expectRejection,
  pendingReconnects,
} from '../helpers/pool_harness';

describe('uts/channel_pool/unit/client_resolution', function () {
  afterEach(function () {
    restoreAll();
  });

  // UTS: channel_pool/unit/RCP9a/name-affinity-0
  it('RCP9a - every handle on a name goes through one client', async function () {
    const harness = setupPool({ size: 4 });
    await harness.pool.open();
    const first = harness.pool.get('chat');
    const second = harness.pool.get('chat');

    await first.publish('e', '1');
    await second.publish('e', '2');
    await first.publish('e', '3');

    expect(clientsFor(harness, 'chat')).to.have.length(3);
    expect(new Set(clientsFor(harness, 'chat')).size).to.equal(1);
  });

  // UTS: channel_pool/unit/RCP9b/balance-by-bound-count-0
  it('RCP9b - new names go to the connected client with the lowest bound count', async function () {
    const harness = setupPool({ size: 3 });
    await harness.pool.open();
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    const handles = names.map((name) => harness.pool.get(name));

    for (const handle of handles) {
      await handle.publish('e', 'd');
    }

    const counts = [0, 0, 0];
    for (const name of names) {
      counts[clientsFor(harness, name)[0]]++;
    }
    expect(counts).to.deep.equal([2, 2, 2]);
  });

  // UTS: channel_pool/unit/RCP9b/prefer-connected-client-1
  it('RCP9b - a new name goes to a connected client while there is one', async function () {
    const harness = setupPool({ size: 2 });
    await harness.pool.open();
    const held = harness.pool.get('held');
    await disconnectClient(harness, 0);
    await held.publish('e', 'd');

    await harness.pool.get('chat').publish('e', 'd');

    expect(clientsFor(harness, 'held')).to.deep.equal([1]);
    expect(clientsFor(harness, 'chat')).to.deep.equal([1]);
  });

  // UTS: channel_pool/unit/RCP9f/move-off-disconnected-client-0
  it('RCP9b, RCP9f - a name moves to a connected client when its client is not connected', async function () {
    const harness = setupPool({ size: 2 });
    await harness.pool.open();
    const channel = harness.pool.get('chat');
    await channel.publish('e', '1');
    const [bound] = clientsFor(harness, 'chat');
    const other = 1 - bound;

    await disconnectClient(harness, bound);
    await channel.publish('e', '2');

    expect(clientsFor(harness, 'chat')).to.deep.equal([bound, other]);
    expect(hasChannel(harness.clients[bound], 'chat')).to.equal(false);
    expect(hasChannel(harness.clients[other], 'chat')).to.equal(true);
  });

  // UTS: channel_pool/unit/RCP9c/keep-binding-none-connected-0
  it('RCP9c, RCP9g - a bound name stays on its client, and is queued, when no client is connected', async function () {
    const harness = setupPool({ size: 2 });
    await harness.pool.open();
    const channel = harness.pool.get('chat');
    await channel.publish('e', '1');
    const [bound] = clientsFor(harness, 'chat');
    await disconnectClient(harness, 0);
    await disconnectClient(harness, 1);

    const published = channel.publish('e', '2');
    await flushAsync();
    const sentWhileDisconnected = clientsFor(harness, 'chat');

    await reconnectClient(harness, bound);
    await published;

    expect(sentWhileDisconnected).to.deep.equal([bound]);
    expect(clientsFor(harness, 'chat')).to.deep.equal([bound, bound]);
  });

  // UTS: channel_pool/unit/RCP9d/unbound-none-connected-0
  it('RCP9d - an unbound name goes to the client with the lowest bound count when no client is connected', async function () {
    const harness = setupPool({ size: 2 });
    harness.refuse.add(0);
    harness.refuse.add(1);
    await harness.pool.open();

    const publishedA = harness.pool.get('a').publish('e', 'd');
    const publishedB = harness.pool.get('b').publish('e', 'd');
    await flushAsync();
    const sentWhileDisconnected = harness.sent.length;

    await reconnectClient(harness, 0);
    await reconnectClient(harness, 1);
    await publishedA;
    await publishedB;

    expect(sentWhileDisconnected).to.equal(0);
    expect([...clientsFor(harness, 'a'), ...clientsFor(harness, 'b')].sort()).to.deep.equal([0, 1]);
  });

  // UTS: channel_pool/unit/RCP9g/failed-client-fails-as-publish-0
  it('RCP9g - an operation on a failed client fails as RealtimeChannel#publish does', async function () {
    const harness = setupPool({ size: 1, failedRetryTimeout: 60000 });
    await harness.pool.open();
    await failClient(harness, 0);

    const error = await expectRejection(harness.pool.get('chat').publish('e', 'd'));
    const channelError = await expectRejection(harness.clients[0].channels.get('other').publish('e', 'd'));

    expect(error.code).to.equal(channelError.code);
    expect(error.statusCode).to.equal(channelError.statusCode);
    expect(clientsFor(harness, 'chat')).to.deep.equal([]);
  });

  // UTS: channel_pool/unit/RCP9g/queue-messages-false-1
  it('RCP9g - with queueMessages false, an operation is not queued', async function () {
    const harness = setupPool({ size: 1, queueMessages: false });
    await harness.pool.open();
    await disconnectClient(harness, 0);

    const error = await expectRejection(harness.pool.get('chat').publish('e', 'd'));

    expect(error).to.not.equal(null);
    expect(error).to.not.equal(undefined);
    expect(clientsFor(harness, 'chat')).to.deep.equal([]);
  });

  // UTS: channel_pool/unit/RCP8b3/get-message-without-connection-1
  it('RCP8b3 - getMessage does not depend on the connection state', async function () {
    const harness = setupPool({ size: 1, failedRetryTimeout: 60000 });
    installMockHttp(
      new MockHttpClient({
        onConnectionAttempt: (conn) => conn.respond_with_success(),
        onRequest: (req) =>
          req.respond_with(200, { name: 'reply', data: 'hello', serial: 's1' }, { 'content-type': 'application/json' }),
      }),
    );
    await harness.pool.open();
    await failClient(harness, 0);

    const message = await harness.pool.get('chat').getMessage('s1');

    expect(message.serial).to.equal('s1');
  });

  // UTS: channel_pool/unit/RCP10a/reconnect-failed-client-0
  it('RCP10a, RCP10b, RCP10c - a failed client is reconnected after failedRetryTimeout', async function () {
    const harness = setupPool({ size: 2, failedRetryTimeout: 50 });
    await harness.pool.open();
    await failClient(harness, 1);
    const attemptsWhenFailed = attemptsOf(harness, 1);

    await flushAsync();
    const attemptsBeforeTimeout = attemptsOf(harness, 1);

    await pollUntil(() => attemptsOf(harness, 1) === attemptsWhenFailed + 1);
    await pollUntil(() => harness.clients[1].connection.state === 'failed');

    harness.reject.delete(1);
    await pollUntil(() => harness.clients[1].connection.state === 'connected');

    expect(attemptsBeforeTimeout).to.equal(attemptsWhenFailed);
    expect(attemptsOf(harness, 1)).to.equal(attemptsWhenFailed + 2);
    expect(harness.clients).to.have.length(2);
  });

  // UTS: channel_pool/unit/RCP10b/reconnect-skipped-1
  it('RCP10b - a due reconnect takes no action if the client is no longer failed', async function () {
    const harness = setupPool({ size: 1, failedRetryTimeout: 300 });
    await harness.pool.open();
    await failClient(harness, 0);
    await reconnectClient(harness, 0);
    await disconnectClient(harness, 0);
    await flushAsync();
    const attempts = attemptsOf(harness, 0);

    // ADVANCE_TIME(1000) in the UTS: wait out the short failedRetryTimeout. It is longer here than in the
    // other tests so that the reconnect cannot fall due before `attempts` is read, which would let a pool
    // that skips the state check pass. The client's own disconnectedRetryTimeout is far longer again, so
    // it makes no attempt of its own meanwhile.
    expect(pendingReconnects(harness)).to.equal(1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await flushAsync();

    expect(attemptsOf(harness, 0)).to.equal(attempts);
    expect(harness.clients[0].connection.state).to.equal('disconnected');
  });
});
