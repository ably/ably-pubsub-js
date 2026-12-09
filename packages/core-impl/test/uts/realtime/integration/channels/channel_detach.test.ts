/**
 * UTS Integration: Channel Detach Tests
 *
 * Spec points: RTL4h, RTL5, RTL5d, RTL5i
 * Source: uts/realtime/integration/channels/channel_detach_test.md
 *
 * The spec asserts only what holds for every implementation (final state, never
 * suspended or failed, the last call resolves). Assertions beyond that (every
 * call resolving, exact state sequences for the interleaved cases, the default
 * errorReason, the empty suspended/failed reason list) are ably-js-specific and
 * are marked "ably-js-specific" at the assertion.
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

describe('uts/realtime/integration/channels/channel_detach', function () {
  this.timeout(30000);

  before(async function () {
    await setupSandbox();
  });

  after(async function () {
    await teardownSandbox();
  });

  async function connectedChannel(prefix: string) {
    const client = new Ably.Realtime({
      key: getApiKey(),
      endpoint: SANDBOX_ENDPOINT,
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);
    await connectAndWait(client);

    const channel = client.channels.get(uniqueChannelName(prefix));
    return { client, channel };
  }

  // Records every state change of the channel from now on, and the reason of any suspended/failed one
  function recordStates(channel: any) {
    const states: string[] = [];
    const errors: any[] = [];
    channel.on((change: any) => {
      states.push(change.current);
      if (change.current === 'suspended' || change.current === 'failed') errors.push(change.reason);
    });
    return { states, errors };
  }

  const settle = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (err: any) => err,
    );

  /**
   * RTL5d - Detach succeeds
   */
  // UTS: realtime/integration/RTL5d/detach-succeeds-0
  it('RTL5d - detach succeeds', async function () {
    const { client, channel } = await connectedChannel('detach-RTL5d');
    await channel.attach();
    expect(channel.state).to.equal('attached');

    await channel.detach();

    expect(channel.state).to.equal('detached');

    await closeAndWait(client);
  });

  /**
   * RTL5d - A normal detach completes without an error
   */
  describe('RTL5d - detach', function () {
    // UTS: realtime/integration/RTL5d/detach-no-error-1
    it('detach from attached resolves and ends detached without error', async function () {
      const { client, channel } = await connectedChannel('detach-RTL5d-clean');
      await channel.attach();
      expect(channel.state).to.equal('attached');

      const { states, errors } = recordStates(channel);
      await channel.detach();

      expect(channel.state).to.equal('detached');
      // ably-js-specific (the spec leaves errorReason open): the library records a default "Channel detached" reason
      expect(channel.errorReason).to.have.property('code', 90001);
      expect(states).to.not.include('suspended');
      expect(states).to.not.include('failed');
      // ably-js-specific (derived from never suspended or failed)
      expect(errors).to.deep.equal([]);
      expect(states).to.deep.equal(['detaching', 'detached']);

      await closeAndWait(client);
    });
  });

  /**
   * RTL5i - Detach while attaching waits for the attach, then detaches
   */
  describe('RTL5i - detach while attaching', function () {
    // UTS: realtime/integration/RTL5i/detach-while-attaching-0
    it('detach while attaching ends detached without error', async function () {
      const { client, channel } = await connectedChannel('detach-while-attaching');
      const { states, errors } = recordStates(channel);

      const [attachErr, detachErr] = await Promise.all([settle(channel.attach()), settle(channel.detach())]);

      // RTL5i: the detach waited for the attach, so the DETACH went out after ATTACHED
      expect(states).to.not.include('suspended');
      // ably-js-specific (derived from never suspended or failed)
      expect(errors).to.deep.equal([]);
      expect(detachErr).to.equal(null);
      // ably-js-specific (the spec leaves the attach's settlement open): the attach resolves too
      expect(attachErr).to.equal(null);
      expect(channel.state).to.equal('detached');
      expect(states).to.deep.equal(['attaching', 'attached', 'detaching', 'detached']);

      await closeAndWait(client);
    });

    // UTS: realtime/integration/RTL5i/detaches-while-attaching-1
    it('several detaches while attaching all resolve with a single detach', async function () {
      const { client, channel } = await connectedChannel('detaches-while-attaching');
      const { states, errors } = recordStates(channel);

      const errs = await Promise.all([
        settle(channel.attach()),
        settle(channel.detach()),
        settle(channel.detach()),
        settle(channel.detach()),
      ]);

      // The spec requires only the last call to resolve; ably-js-specific: every call resolves
      expect(errs).to.deep.equal([null, null, null, null]);
      expect(channel.state).to.equal('detached');
      expect(states).to.not.include('suspended');
      // ably-js-specific (derived from never suspended or failed)
      expect(errors).to.deep.equal([]);
      expect(states).to.deep.equal(['attaching', 'attached', 'detaching', 'detached']);

      await closeAndWait(client);
    });
  });

  /**
   * RTL4h / RTL5i - Interleaved attach and detach requests end in the state the last one asked for
   */
  describe('RTL4h / RTL5i - interleaved attach and detach', function () {
    // UTS: realtime/integration/RTL4h/detach-attach-detach-attach-3
    it('detach, attach, detach, attach from attached: all four resolve and the channel ends attached', async function () {
      const { client, channel } = await connectedChannel('detach-attach-detach-attach');
      await channel.attach();
      expect(channel.state).to.equal('attached');
      const { states, errors } = recordStates(channel);

      const errs = await Promise.all([
        settle(channel.detach()),
        settle(channel.attach()),
        settle(channel.detach()),
        settle(channel.attach()),
      ]);

      // The spec requires only the last call to resolve; ably-js-specific: every call resolves
      expect(errs).to.deep.equal([null, null, null, null]);
      expect(channel.state).to.equal('attached');
      expect(states).to.not.include('suspended');
      // ably-js-specific (derived from never suspended or failed)
      expect(errors).to.deep.equal([]);
      // ably-js-specific: the spec does not assert the exact state sequence
      expect(states).to.deep.equal(['detaching', 'detached', 'attaching', 'attached']);

      await closeAndWait(client);
    });

    // UTS: realtime/integration/RTL5i/attach-detach-attach-detach-2
    it('attach, detach, attach, detach from initialized: all four resolve and the channel ends detached', async function () {
      const { client, channel } = await connectedChannel('attach-detach-attach-detach');
      expect(channel.state).to.equal('initialized');
      const { states, errors } = recordStates(channel);

      const errs = await Promise.all([
        settle(channel.attach()),
        settle(channel.detach()),
        settle(channel.attach()),
        settle(channel.detach()),
      ]);

      // The spec requires only the last call to resolve; ably-js-specific: every call resolves
      expect(errs).to.deep.equal([null, null, null, null]);
      expect(channel.state).to.equal('detached');
      expect(states).to.not.include('suspended');
      // ably-js-specific (derived from never suspended or failed)
      expect(errors).to.deep.equal([]);
      // ably-js-specific: the spec does not assert the exact state sequence
      expect(states).to.deep.equal(['attaching', 'attached', 'detaching', 'detached']);

      await closeAndWait(client);
    });
  });
});
