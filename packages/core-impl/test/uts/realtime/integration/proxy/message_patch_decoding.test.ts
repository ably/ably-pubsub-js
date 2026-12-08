/**
 * UTS Proxy Integration: Message Patch Decoding Tests
 *
 * Spec points: MPD4, TM2v
 * Source: specification/uts/realtime/integration/proxy/message_patch_decoding.md
 */

import { expect } from 'chai';
import {
  Ably,
  setupSandbox,
  teardownSandbox,
  getApiKey,
  getKeyParts,
  trackClient,
  connectAndWait,
  closeAndWait,
  generateJWT,
  uniqueChannelName,
  pollUntil,
} from '../sandbox';
import { createProxySession, waitForProxy, ProxySession } from '../helpers/proxy';

describe('uts/realtime/integration/proxy/message_patch_decoding', function () {
  this.timeout(120000);

  let session: ProxySession | null = null;

  before(async function () {
    await waitForProxy();
    await setupSandbox();
  });

  after(async function () {
    await teardownSandbox();
  });

  afterEach(async function () {
    if (session) {
      await session.close();
      session = null;
    }
  });

  /**
   * MPD4 -- Received patch operation with an unknown op is kept
   *
   * The proxy injects a MESSAGE_PATCH whose operations include one with an op
   * that the spec does not define. The SDK delivers the patch with the
   * operation kept, and the channel and connection carry on working.
   */
  // UTS: realtime/proxy/MPD4/unknown-operation-kept-0
  it('MPD4 - received patch operation with an unknown op is kept', async function () {
    const channelName = uniqueChannelName('message-patch-unknown-op');

    // A clean passthrough session: the patch is injected imperatively once attached
    session = await createProxySession({ rules: [] });

    // Token auth, as basic auth is refused over the proxy's non-TLS connection
    const { keyName, keySecret } = getKeyParts(getApiKey());
    const client = new Ably.Realtime({
      authCallback: (_params: any, cb: any) => {
        cb(null, generateJWT({ keyName, keySecret }));
      },
      endpoint: 'localhost',
      port: session.proxyPort,
      tls: false,
      useBinaryProtocol: false,
      autoConnect: false,
    } as any);
    trackClient(client);

    await connectAndWait(client, 15000);

    const channel = client.channels.get(channelName);
    const received: any[] = [];
    await channel.subscribe((msg: any) => received.push(msg));
    if (channel.state !== 'attached') {
      await channel.attach();
    }

    const channelStateChanges: any[] = [];
    channel.on((change: any) => channelStateChanges.push(change));

    // Inject a MESSAGE_PATCH with an operation whose op is unknown
    await session.triggerAction({
      type: 'inject_to_client',
      message: {
        action: 15, // MESSAGE
        channel: channelName,
        id: 'injected:0',
        timestamp: 1700000000000,
        messages: [
          {
            action: 6, // MESSAGE_PATCH
            serial: 'msg-serial-1',
            version: { serial: 'version-serial-2', timestamp: 1700000000000 },
            patches: {
              data: [
                { op: 'append', path: '/text', data: 'lo' },
                { op: 'move', path: '/a' },
              ],
            },
          },
        ],
      },
    });

    await pollUntil(() => (received.length >= 1 ? true : null), { timeout: 10000 });

    // A real message published afterwards still arrives, so the channel is still working
    await channel.publish('after', 'still-working');

    await pollUntil(() => (received.length >= 2 ? true : null), { timeout: 10000 });

    // The patch was delivered with both of its operations, in order
    const patch = received[0];
    expect(patch.action).to.equal('message.patch');
    expect(patch.serial).to.equal('msg-serial-1');
    expect(patch.version.serial).to.equal('version-serial-2');

    const ops = patch.patches.data;
    expect(ops).to.have.length(2);
    expect(ops[0].op).to.equal('append');
    expect(ops[0].path).to.equal('/text');
    expect(ops[0].data).to.equal('lo');

    // The unknown operation is kept as received
    expect(ops[1].op).to.equal('move');
    expect(ops[1].path).to.equal('/a');
    expect(ops[1].data == null).to.equal(true);
    expect(ops[1].encoding == null).to.equal(true);

    // The message published afterwards arrived
    expect(received[1].name).to.equal('after');
    expect(received[1].data).to.equal('still-working');

    // Neither the channel nor the connection changed state or failed
    expect(channelStateChanges).to.have.length(0);
    expect(channel.state).to.equal('attached');
    expect(channel.errorReason == null).to.equal(true);
    expect(client.connection.state).to.equal('connected');

    await closeAndWait(client);
  });
});
