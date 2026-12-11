/**
 * UTS: Realtime Channel Pool Logging Tests
 *
 * Spec points: RCP12a, RCP12c
 * Source: uts/channel_pool/unit/pool_logging.md
 *
 * Timers: the reconnect step uses a short real failedRetryTimeout and pollUntil instead of
 * ADVANCE_TIME, as in client_resolution.test.ts.
 *
 * Adapted: the UTS checks every captured line, and allows an SDK whose client itself logs a
 * connection key to check the pool's own lines instead. ably-js's realtime client logs its
 * connection key and client options at its most verbose level (see deviations.md), so the
 * credential assertions run on the pool's lines, which ably-js tags with `RealtimeChannelPool`.
 */

import { expect } from 'chai';
import { restoreAll, pollUntil } from '../../helpers';
import { setupPool, failClient } from '../helpers/pool_harness';

describe('uts/channel_pool/unit/pool_logging', function () {
  afterEach(function () {
    restoreAll();
  });

  // UTS: channel_pool/unit/RCP12c/no-credentials-in-logs-0
  it('RCP12a, RCP12c - the pool logs through the log handler, without credentials', async function () {
    const lines: string[] = [];
    const harness = setupPool({
      size: 2,
      failedRetryTimeout: 20,
      logLevel: 4,
      logHandler: (msg) => lines.push(msg),
    });

    await harness.pool.open();
    const channel = harness.pool.get('chat');
    await channel.publish('e', '1');
    await failClient(harness, 0);
    await failClient(harness, 1);
    harness.reject.clear();
    await pollUntil(() => harness.clients.every((c) => c.connection.state === 'connected'));
    await channel.publish('e', '2');
    channel.release();
    await harness.pool.close();

    expect(lines.length).to.be.greaterThan(0);
    // DEVIATION (adapted): restricted to the pool's own lines; see the file header.
    const poolLines = lines.filter((line) => line.includes('RealtimeChannelPool'));
    expect(poolLines.length).to.be.greaterThan(0);
    for (const line of poolLines) {
      for (const secret of ['keySecret', 'appId.keyId:keySecret', 'connection-key-0', 'connection-key-1']) {
        expect(line).to.not.contain(secret);
      }
    }
  });
});
