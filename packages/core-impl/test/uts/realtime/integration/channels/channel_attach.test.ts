/**
 * UTS Integration: Channel Attach Tests
 *
 * Spec points: RTL4, RTL4c, RTL4h, RTL14
 * Source: uts/realtime/integration/channels/channel_attach_test.md
 * The detach tests (RTL5d, RTL5i) are in channel_detach.test.ts.
 *
 * The RTL4h tests assert more than the spec in places (awaiting every call so
 * that a rejection fails the test, the empty suspended/failed reason list, the
 * 90000 superseded error, the absence of 'attaching' in detach, attach, detach);
 * those stricter assertions are ably-js-specific and are marked as such at the
 * assertion. The state sequences of the first two RTL4h tests are mandated by
 * RTL4h and are in the spec.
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
} from '../sandbox';

describe('uts/realtime/integration/channels/channel_attach', function () {
  this.timeout(30000);

  before(async function () {
    await setupSandbox();
  });

  after(async function () {
    await teardownSandbox();
  });

  /**
   * RTL4c - Attach succeeds
   */
  // UTS: realtime/integration/RTL4c/attach-succeeds-0
  it('RTL4c - attach succeeds', async function () {
    const channelName = uniqueChannelName('attach-RTL4c');

    const client = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    await connectAndWait(client);

    const channel = client.channels.get(channelName);
    expect(channel.state).to.equal('initialized');

    await channel.attach();

    expect(channel.state).to.equal('attached');
    expect(channel.errorReason).to.be.null;

    await closeAndWait(client);
  });

  /**
   * RTL14 - Insufficient capability causes publish failure
   */
  // UTS: realtime/integration/RTL14/insufficient-capability-failed-0
  it('RTL14 - publish with subscribe-only key fails with 40160', async function () {
    const channelName = uniqueChannelName('publish-not-allowed');

    const client = new Ably.Realtime({
      key: getApiKey(3),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    await connectAndWait(client);

    const channel = client.channels.get(channelName);
    await channel.attach();
    expect(channel.state).to.equal('attached');

    let error: any = null;
    try {
      await channel.publish('test', 'data');
    } catch (err: any) {
      error = err;
    }

    expect(error).to.not.be.null;
    expect(error.code).to.equal(40160);
    expect(error.statusCode).to.equal(401);

    expect(client.connection.state).to.equal('connected');

    await closeAndWait(client);
  });

  /**
   * RTL4h - Attach while detaching waits for the detach, then attaches
   *
   * Leaving a channel and joining it again straight away: the server's
   * DETACHED reply to the first detach must not be mistaken for a
   * server-initiated detach of the new attach.
   */
  describe('RTL4h - attach while detaching', function () {
    async function connectedAttachedChannel(prefix: string) {
      const client = new Ably.Realtime({
        key: getApiKey(),
        endpoint: SANDBOX_ENDPOINT,
        autoConnect: false,
        useBinaryProtocol: false,
      });
      trackClient(client);
      await connectAndWait(client);

      const channel = client.channels.get(uniqueChannelName(prefix));
      await channel.attach();
      expect(channel.state).to.equal('attached');

      const states: string[] = [];
      const errors: any[] = [];
      channel.on((change: any) => {
        states.push(change.current);
        if (change.current === 'suspended' || change.current === 'failed') errors.push(change.reason);
      });
      return { client, channel, states, errors };
    }

    // UTS: realtime/integration/RTL4h/attach-while-detaching-0
    it('attach straight after an un-awaited detach resolves and ends attached', async function () {
      const { client, channel, states, errors } = await connectedAttachedChannel('attach-while-detaching');

      const detachPromise = channel.detach();
      await channel.attach();
      // ably-js-specific (the spec allows the detach to settle as superseded): the detach resolves
      await detachPromise;

      expect(channel.state).to.equal('attached');
      expect(states).to.not.include('suspended');
      // ably-js-specific (derived from never suspended or failed)
      expect(errors).to.deep.equal([]);
      expect(states).to.deep.equal(['detaching', 'detached', 'attaching', 'attached']);

      await closeAndWait(client);
    });

    // UTS: realtime/integration/RTL4h/attaches-while-detaching-1
    it('several attaches queued behind a detach all resolve', async function () {
      const { client, channel, states, errors } = await connectedAttachedChannel('attaches-while-detaching');

      const detachPromise = channel.detach();
      // ably-js-specific (the spec requires only the last attach to resolve): every call resolves
      await Promise.all([channel.attach(), channel.attach(), channel.attach()]);
      await detachPromise;

      expect(channel.state).to.equal('attached');
      // ably-js-specific (derived from never suspended or failed)
      expect(errors).to.deep.equal([]);
      expect(states).to.deep.equal(['detaching', 'detached', 'attaching', 'attached']);

      await closeAndWait(client);
    });

    // UTS: realtime/integration/RTL4h/detach-attach-detach-2
    it('detach, attach, detach in quick succession ends detached without error', async function () {
      const { client, channel, states, errors } = await connectedAttachedChannel('detach-attach-detach');

      const detach1 = channel.detach();
      const attachResult = channel.attach().then(
        () => null,
        (err: any) => err,
      );
      const detach2 = channel.detach();

      // The spec requires only detach2 to resolve; ably-js-specific: detach1 resolves too
      await detach1;
      await detach2;
      const attachErr = await attachResult;

      // The later detach wins; the attach in the middle is reported as superseded, not as a channel failure
      // (ably-js-specific: the spec leaves the settlement of the middle attach and the state sequence open)
      expect(attachErr).to.have.property('code', 90000);
      expect(channel.state).to.equal('detached');
      expect(states).to.not.include('suspended');
      expect(states).to.not.include('attaching');
      // ably-js-specific (derived from never suspended or failed)
      expect(errors).to.deep.equal([]);

      await closeAndWait(client);
    });
  });
});
