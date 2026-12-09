/**
 * UTS: Channel Attach Tests
 *
 * Spec points: RTL4a, RTL4b, RTL4c, RTL4c1, RTL4f, RTL4g, RTL4h,
 *              RTL4i, RTL4j, RTL4k, RTL4l, RTL4m
 * Source: uts/test/realtime/unit/channels/channel_attach_test.md
 *
 * Tests channel attach lifecycle: no-op patterns, concurrent attach,
 * ATTACH message contents, timeout handling, resume flags, modes/params.
 *
 * Deviation: RTL4g (errorReason clearing) — ably-js does NOT clear
 *   errorReason on successful re-attach from FAILED state.
 * Deviation: RTL16a (setOptions reattach) — ably-js does NOT transition
 *   through 'attaching' during setOptions reattach (see channel_options tests).
 */

import { expect } from 'chai';
import { MockWebSocket } from '../../../mock_websocket';
import { MockHttpClient } from '../../../mock_http';
import {
  Ably,
  installMockWebSocket,
  installMockHttp,
  enableFakeTimers,
  restoreAll,
  trackClient,
  flushAsync,
} from '../../../helpers';

describe('uts/realtime/unit/channels/channel_attach', function () {
  afterEach(function () {
    restoreAll();
  });

  /**
   * RTL4a - Attach when already attached is no-op
   */
  // UTS: realtime/unit/RTL4a/already-attached-noop-0
  it('RTL4a - attach when already attached is no-op', async function () {
    let attachMessageCount = 0;

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          attachMessageCount++;
          mock.active_connection!.send_to_client({
            action: 11, // ATTACHED
            channel: msg.channel,
            flags: 0,
          });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    const channel = client.channels.get('test-RTL4a');
    await channel.attach();
    expect(channel.state).to.equal('attached');
    expect(attachMessageCount).to.equal(1);

    // Second attach should be no-op
    const result = await channel.attach();
    client.close();
    expect(result).to.be.null;
    expect(attachMessageCount).to.equal(1); // No additional ATTACH sent
  });

  /**
   * RTL4h - Concurrent attach while attaching waits for completion
   */
  // UTS: realtime/unit/RTL4h/attach-while-attaching-0
  it('RTL4h - concurrent attach while attaching', async function () {
    let attachMessageCount = 0;
    let pendingAttachChannel: string | null = null;

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          attachMessageCount++;
          pendingAttachChannel = msg.channel;
          // Don't respond immediately — let the test control timing
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    const channel = client.channels.get('test-RTL4h');

    // Start first attach (don't await yet)
    const attach1 = channel.attach();

    // Wait for the channel to enter attaching state
    await new Promise<void>((resolve) => {
      if (channel.state === 'attaching') return resolve();
      channel.once('attaching', () => resolve());
    });

    // Start second attach while still attaching
    const attach2 = channel.attach();

    // Now respond with ATTACHED
    mock.active_connection!.send_to_client({
      action: 11, // ATTACHED
      channel: pendingAttachChannel!,
      flags: 0,
    });

    // Both should resolve
    await attach1;
    await attach2;

    expect(channel.state).to.equal('attached');
    expect(attachMessageCount).to.equal(1); // Only one ATTACH message sent
    client.close();
  });

  /**
   * RTL4g - Attach from FAILED state
   *
   * Deviation: ably-js does NOT clear errorReason on successful re-attach.
   */
  // UTS: realtime/unit/RTL4g/attach-from-failed-0
  it('RTL4g - attach from failed state', async function () {
    let attachCount = 0;

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          attachCount++;
          if (attachCount === 1) {
            // First attach: respond with ERROR
            mock.active_connection!.send_to_client({
              action: 9, // ERROR
              channel: msg.channel,
              error: {
                message: 'Channel denied',
                code: 40160,
                statusCode: 401,
              },
            });
          } else {
            // Subsequent attach: succeed
            mock.active_connection!.send_to_client({
              action: 11, // ATTACHED
              channel: msg.channel,
              flags: 0,
            });
          }
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    const channel = client.channels.get('test-RTL4g');

    // First attach fails
    try {
      await channel.attach();
      expect.fail('Expected attach to fail');
    } catch (err: any) {
      expect(err.code).to.equal(40160);
    }
    expect(channel.state).to.equal('failed');
    expect(channel.errorReason).to.not.be.null;

    // Second attach from FAILED state should succeed
    await channel.attach();
    expect(channel.state).to.equal('attached');
    // Deviation: errorReason is NOT cleared in ably-js
    expect(channel.errorReason).to.not.be.null;
    client.close();
  });

  /**
   * RTL4b - Attach fails when connection is closed
   */
  // UTS: realtime/unit/RTL4b/fails-connection-closed-0
  it('RTL4b - attach fails when connection closed', async function () {
    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 7) {
          // CLOSE
          mock.active_connection!.send_to_client({
            action: 8, // CLOSED
          });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    client.close();
    await new Promise<void>((resolve) => client.connection.once('closed', resolve));
    expect(client.connection.state).to.equal('closed');

    const channel = client.channels.get('test-RTL4b-closed');
    try {
      await channel.attach();
      expect.fail('Expected attach to fail');
    } catch (err: any) {
      expect(err).to.not.be.null;
    }
    expect(channel.state).to.not.equal('attached');
  });

  /**
   * RTL4b - Attach fails when connection is failed
   */
  // UTS: realtime/unit/RTL4b/fails-connection-failed-1
  it('RTL4b - attach fails when connection failed', async function () {
    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    // Send a fatal ERROR to put connection in FAILED state
    mock.active_connection!.send_to_client({
      action: 9, // ERROR
      error: {
        message: 'Fatal error',
        code: 80000,
        statusCode: 400,
      },
    });
    await new Promise<void>((resolve) => client.connection.once('failed', resolve));

    const channel = client.channels.get('test-RTL4b-failed');
    try {
      await channel.attach();
      expect.fail('Expected attach to fail');
    } catch (err: any) {
      expect(err).to.not.be.null;
    }
    expect(channel.state).to.not.equal('attached');
  });

  /**
   * RTL4b - Attach fails when connection is suspended
   */
  // UTS: realtime/unit/RTL4b/fails-connection-suspended-2
  it('RTL4b - attach fails when connection suspended', async function () {
    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        conn.respond_with_refused();
      },
    });
    installMockWebSocket(mock.constructorFn);

    const httpMock = new MockHttpClient({
      onConnectionAttempt: (conn) => conn.respond_with_success(),
      onRequest: (req) => req.respond_with(200, 'yes'),
    });
    installMockHttp(httpMock);

    const clock = enableFakeTimers();

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
      disconnectedRetryTimeout: 500,
      fallbackHosts: [],
    });
    trackClient(client);

    client.connect();

    // Pump event loop to let initial failure happen
    for (let i = 0; i < 30; i++) {
      clock.tick(0);
      await flushAsync();
    }

    // Advance past connectionStateTtl to reach suspended
    await clock.tickAsync(121000);

    for (let i = 0; i < 30; i++) {
      clock.tick(0);
      await flushAsync();
    }

    expect(client.connection.state).to.equal('suspended');

    const channel = client.channels.get('test-RTL4b-suspended');
    try {
      await channel.attach();
      expect.fail('Expected attach to fail');
    } catch (err: any) {
      expect(err).to.not.be.null;
    }
    expect(channel.state).to.not.equal('attached');
  });

  /**
   * RTL4i - Attach queued when connection is connecting
   */
  // UTS: realtime/unit/RTL4i/queued-while-connecting-0
  it('RTL4i - attach queued when connecting', async function () {
    let pendingConnection: any = null;

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        pendingConnection = conn;
        // Don't respond yet — hold in connecting state
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          mock.active_connection!.send_to_client({
            action: 11, // ATTACHED
            channel: msg.channel,
            flags: 0,
          });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    // Wait for connecting state
    await new Promise<void>((resolve) => {
      if (client.connection.state === 'connecting') return resolve();
      client.connection.once('connecting', () => resolve());
    });

    const channel = client.channels.get('test-RTL4i');

    // Start attach while connecting (don't await)
    const attachPromise = channel.attach();

    // Channel should immediately enter attaching state
    await flushAsync();
    expect(channel.state).to.equal('attaching');

    // Complete the connection
    mock.active_connection = pendingConnection;
    pendingConnection.respond_with_connected();

    // Attach should complete
    await attachPromise;
    expect(channel.state).to.equal('attached');
    client.close();
  });

  /**
   * RTL4c - Attach sends ATTACH message and transitions to attaching
   */
  // UTS: realtime/unit/RTL4c/sends-attach-message-1
  it('RTL4c - ATTACH message sent, transitions to attaching', async function () {
    let capturedAttachMsg: any = null;

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          capturedAttachMsg = msg;
          mock.active_connection!.send_to_client({
            action: 11, // ATTACHED
            channel: msg.channel,
            flags: 0,
          });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    const channel = client.channels.get('test-RTL4c');

    let stateDuringAttach: string | null = null;
    channel.once('attaching', () => {
      stateDuringAttach = channel.state;
    });

    await channel.attach();

    expect(stateDuringAttach).to.equal('attaching');
    expect(channel.state).to.equal('attached');
    expect(capturedAttachMsg).to.not.be.null;
    expect(capturedAttachMsg.action).to.equal(10);
    expect(capturedAttachMsg.channel).to.equal('test-RTL4c');
    client.close();
  });

  /**
   * RTL4c1 - ATTACH message includes channelSerial when available
   *
   * First ATTACH has no channelSerial. After receiving ATTACHED with a
   * channelSerial, a subsequent reattach includes it.
   *
   * Note: Uses setOptions() to trigger reattach, since detach clears
   * channelSerial in ably-js.
   */
  // UTS: realtime/unit/RTL4c1/includes-channel-serial-0
  it('RTL4c1 - ATTACH includes channelSerial on reattach', async function () {
    const capturedAttachMsgs: any[] = [];

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          capturedAttachMsgs.push({ ...msg });
          mock.active_connection!.send_to_client({
            action: 11, // ATTACHED
            channel: msg.channel,
            channelSerial: 'serial-from-server-1',
            flags: 0,
          });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    const channel = client.channels.get('test-RTL4c1');

    // First attach — no channelSerial yet
    await channel.attach();

    // Trigger reattach via setOptions (preserves channelSerial unlike detach)
    await channel.setOptions({ params: { rewind: '1' } });

    client.close();
    expect(capturedAttachMsgs.length).to.equal(2);
    // First ATTACH should have no channelSerial
    expect(capturedAttachMsgs[0].channelSerial).to.satisfy((v: any) => !v, 'First ATTACH should have no channelSerial');
    // Second ATTACH should include the serial from the server
    expect(capturedAttachMsgs[1].channelSerial).to.equal('serial-from-server-1');
  });

  /**
   * RTL4f - Attach times out and transitions to suspended
   */
  // UTS: realtime/unit/RTL4f/timeout-to-suspended-0
  it('RTL4f - attach timeout transitions to suspended', async function () {
    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (_msg) => {
        // Don't respond to ATTACH — simulate timeout
      },
    });
    installMockWebSocket(mock.constructorFn);

    const clock = enableFakeTimers();

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
      realtimeRequestTimeout: 100,
    });
    trackClient(client);

    // Connect using real-ish timing then switch to fake clock
    client.connect();

    // Pump to let connection establish
    for (let i = 0; i < 20; i++) {
      clock.tick(0);
      await flushAsync();
    }
    expect(client.connection.state).to.equal('connected');

    const channel = client.channels.get('test-RTL4f');

    // Start attach (don't await — it will timeout)
    let attachError: any = null;
    const attachPromise = channel.attach().catch((err: any) => {
      attachError = err;
    });

    // Pump to let attach start
    for (let i = 0; i < 10; i++) {
      clock.tick(0);
      await flushAsync();
    }

    // Advance past the timeout
    await clock.tickAsync(150);

    await attachPromise;

    expect(channel.state).to.equal('suspended');
    expect(attachError).to.not.be.null;
  });

  /**
   * RTL4k - ATTACH includes params from ChannelOptions
   */
  // UTS: realtime/unit/RTL4k/includes-channel-params-0
  it('RTL4k - ATTACH includes params', async function () {
    let capturedAttachMsg: any = null;

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          capturedAttachMsg = msg;
          mock.active_connection!.send_to_client({
            action: 11, // ATTACHED
            channel: msg.channel,
            flags: 0,
          });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    const channel = client.channels.get('test-RTL4k', {
      params: { rewind: '1', delta: 'vcdiff' },
    });

    await channel.attach();

    client.close();
    expect(capturedAttachMsg).to.not.be.null;
    expect(capturedAttachMsg.params).to.not.be.null;
    expect(capturedAttachMsg.params).to.not.be.undefined;
    expect(capturedAttachMsg.params.rewind).to.equal('1');
    expect(capturedAttachMsg.params.delta).to.equal('vcdiff');
  });

  /**
   * RTL4l - ATTACH includes modes as flags
   */
  // UTS: realtime/unit/RTL4l/modes-encoded-as-flags-0
  it('RTL4l - ATTACH includes modes as flags', async function () {
    const PUBLISH = 131072; // 1 << 17
    const SUBSCRIBE = 262144; // 1 << 18

    let capturedAttachMsg: any = null;

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          capturedAttachMsg = msg;
          mock.active_connection!.send_to_client({
            action: 11, // ATTACHED
            channel: msg.channel,
            flags: PUBLISH | SUBSCRIBE,
          });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    const channel = client.channels.get('test-RTL4l', {
      modes: ['PUBLISH', 'SUBSCRIBE'],
    });

    await channel.attach();

    client.close();
    expect(capturedAttachMsg).to.not.be.null;
    expect(capturedAttachMsg.flags).to.not.be.null;
    expect(capturedAttachMsg.flags).to.not.be.undefined;
    expect(capturedAttachMsg.flags & PUBLISH).to.not.equal(0);
    expect(capturedAttachMsg.flags & SUBSCRIBE).to.not.equal(0);
  });

  /**
   * RTL4m - Channel modes populated from ATTACHED response flags
   */
  // UTS: realtime/unit/RTL4m/modes-from-attached-0
  it('RTL4m - modes populated from ATTACHED flags', async function () {
    const PUBLISH = 131072; // 1 << 17
    const MESSAGE_SUBSCRIBE = 262144; // 1 << 18

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          mock.active_connection!.send_to_client({
            action: 11, // ATTACHED
            channel: msg.channel,
            flags: PUBLISH | MESSAGE_SUBSCRIBE,
          });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    const channel = client.channels.get('test-RTL4m');
    await channel.attach();

    client.close();
    expect(channel.modes).to.not.be.null;
    expect(channel.modes).to.not.be.undefined;
    const modes = channel.modes!.map((m: string) => m.toUpperCase());
    expect(modes).to.include('PUBLISH');
    expect(modes).to.include('MESSAGE_SUBSCRIBE');
  });

  /**
   * RTL4j - the library no longer sets the ATTACH_RESUME flag
   *
   * As of specification version 6.1.0 RTL4j has been deleted: the server now
   * makes the resumability decision, so the client need not set ATTACH_RESUME
   * on any ATTACH, including reattaches of a previously-attached channel.
   */
  // UTS: realtime/unit/RTL4j/attach-resume-flag-not-set-0
  it('RTL4j - ATTACH_RESUME flag not set on reattach', async function () {
    const ATTACH_RESUME = 32; // 1 << 5
    const capturedAttachMsgs: any[] = [];

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          capturedAttachMsgs.push({ ...msg });
          mock.active_connection!.send_to_client({
            action: 11, // ATTACHED
            channel: msg.channel,
            flags: 0,
          });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));

    const channel = client.channels.get('test-RTL4j');

    // First attach (clean)
    await channel.attach();

    // Trigger reattach while attached via setOptions
    await channel.setOptions({ params: { rewind: '1' } });

    client.close();
    expect(capturedAttachMsgs.length).to.equal(2);

    // Neither ATTACH should have the ATTACH_RESUME flag set
    expect((capturedAttachMsgs[0].flags || 0) & ATTACH_RESUME).to.equal(0);
    expect((capturedAttachMsgs[1].flags || 0) & ATTACH_RESUME).to.equal(0);
  });

  /**
   * RTL4h - Attach while detaching waits then attaches
   *
   * Calling attach while a detach is pending should wait for detach to
   * complete and then perform the attach. The ATTACH must not be sent until
   * the server's DETACHED has arrived; otherwise that DETACHED would be
   * mistaken for a server-initiated detach of the new attach (RTL13).
   */
  describe('RTL4h - attach while detaching', function () {
    // Connects a client whose server answers ATTACH immediately but holds back
    // the DETACHED reply, so each test decides when the detach completes.
    async function connectWithPendingDetach(channelName: string, opts: Record<string, unknown> = {}) {
      const messagesFromClient: any[] = [];
      const mock = new MockWebSocket({
        onConnectionAttempt: (conn) => {
          mock.active_connection = conn;
          conn.respond_with_connected();
        },
        onMessageFromClient: (msg) => {
          messagesFromClient.push({ ...msg });
          if (msg.action === 10) {
            // ATTACH
            mock.active_connection!.send_to_client({ action: 11, channel: msg.channel, flags: 0 });
          }
          // DETACH: no reply, the test sends DETACHED when it wants the detach to finish
        },
      });
      installMockWebSocket(mock.constructorFn);

      const client = new Ably.Realtime({
        key: 'appId.keyId:keySecret',
        autoConnect: false,
        useBinaryProtocol: false,
        ...opts,
      });
      trackClient(client);
      client.connect();
      await new Promise<void>((resolve) => client.connection.once('connected', resolve));

      const channel = client.channels.get(channelName);
      const states: string[] = [];
      channel.on((change: any) => states.push(change.current));
      await channel.attach();
      expect(channel.state).to.equal('attached');
      return { client, channel, mock, messagesFromClient, states };
    }

    // Variant of connectWithPendingDetach for tests driven by the fake clock
    async function connectWithPendingDetachFakeTimers(clock: any, channelName: string) {
      const messagesFromClient: any[] = [];
      const mock = new MockWebSocket({
        onConnectionAttempt: (conn) => {
          mock.active_connection = conn;
          conn.respond_with_connected();
        },
        onMessageFromClient: (msg) => {
          messagesFromClient.push({ ...msg });
          if (msg.action === 10) {
            mock.active_connection!.send_to_client({ action: 11, channel: msg.channel, flags: 0 });
          }
        },
      });
      installMockWebSocket(mock.constructorFn);
      const client = new Ably.Realtime({
        key: 'appId.keyId:keySecret',
        autoConnect: false,
        useBinaryProtocol: false,
        realtimeRequestTimeout: 100,
      });
      trackClient(client);
      client.connect();
      for (let i = 0; i < 20; i++) {
        clock.tick(0);
        await flushAsync();
      }
      const channel = client.channels.get(channelName);
      await channel.attach();
      expect(channel.state).to.equal('attached');
      return { client, channel, mock, messagesFromClient };
    }

    const actions = (messages: any[]) => messages.map((m) => m.action);

    // UTS: realtime/unit/RTL4h/attach-while-detaching-1
    it('waits for the DETACHED reply before sending ATTACH', async function () {
      const { client, channel, mock, messagesFromClient, states } =
        await connectWithPendingDetach('test-RTL4h-detaching');

      const detachFuture = channel.detach();
      expect(channel.state).to.equal('detaching');
      const attachFuture = channel.attach();
      await flushAsync();

      // Nothing has changed while the detach is pending
      expect(channel.state).to.equal('detaching');
      expect(actions(messagesFromClient)).to.deep.equal([10, 12]); // ATTACH, DETACH

      mock.active_connection!.send_to_client({ action: 13, channel: 'test-RTL4h-detaching' }); // DETACHED

      // ably-js-specific (the spec allows the detach to settle as superseded): the detach resolves
      // (it is not superseded) and then the attach completes
      await detachFuture;
      await attachFuture;

      expect(channel.state).to.equal('attached');
      expect(actions(messagesFromClient)).to.deep.equal([10, 12, 10]); // ATTACH, DETACH, ATTACH
      expect(states).to.deep.equal(['attaching', 'attached', 'detaching', 'detached', 'attaching', 'attached']);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('sends a single ATTACH for several attaches queued behind the detach', async function () {
      const { client, channel, mock, messagesFromClient } = await connectWithPendingDetach('test-RTL4h-multi');

      const detachFuture = channel.detach();
      // Call _attach directly so the number of callbacks per waiting attach can be counted;
      // attach() would record the request like this before calling _attach
      channel._requestedState = 'attached';
      const callbackCounts = [0, 0, 0];
      const callbackErrors: any[] = [];
      callbackCounts.forEach((_, i) =>
        channel._attach(false, null, (err: any) => {
          callbackCounts[i]++;
          callbackErrors.push(err);
        }),
      );
      await flushAsync();
      expect(actions(messagesFromClient)).to.deep.equal([10, 12]);
      expect(callbackCounts).to.deep.equal([0, 0, 0]);

      mock.active_connection!.send_to_client({ action: 13, channel: 'test-RTL4h-multi' });
      await detachFuture;
      await flushAsync();

      expect(channel.state).to.equal('attached');
      expect(callbackCounts).to.deep.equal([1, 1, 1]); // each waiting attach completes exactly once
      expect(callbackErrors.length).to.equal(3);
      callbackErrors.forEach((err) => expect(err).to.not.be.ok); // and each one succeeds
      expect(actions(messagesFromClient)).to.deep.equal([10, 12, 10]);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('lets a later detach() win over a queued attach', async function () {
      const { client, channel, mock, messagesFromClient } = await connectWithPendingDetach('test-RTL4h-redetach');

      const detach1 = channel.detach();
      const attachFuture = channel.attach();
      const attachResult = attachFuture.then(
        () => null,
        (err: any) => err,
      );
      const detach2 = channel.detach();
      await flushAsync();

      mock.active_connection!.send_to_client({ action: 13, channel: 'test-RTL4h-redetach' });
      await detach1;
      await detach2;
      const attachErr = await attachResult;

      expect(attachErr).to.have.property('code', 90000);
      expect(attachErr).to.have.property('statusCode', 409);
      expect(channel.state).to.equal('detached');
      expect(actions(messagesFromClient)).to.deep.equal([10, 12]); // no further ATTACH
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('resolves the attach without a new ATTACH when the detach times out', async function () {
      const clock = enableFakeTimers();
      const { client, channel, messagesFromClient } = await connectWithPendingDetachFakeTimers(
        clock,
        'test-RTL4h-timeout',
      );

      const detachResult = channel.detach().then(
        () => null,
        (err: any) => err,
      );
      const attachFuture = channel.attach();
      await flushAsync();
      await clock.tickAsync(150); // past realtimeRequestTimeout; RTL5f returns the channel to attached

      const detachErr = await detachResult;
      expect(detachErr).to.have.property('code', 90007);
      const result = await attachFuture; // already attached, so there is nothing to do (RTL4a)
      expect(result).to.have.property('current', 'attached');
      expect(channel.state).to.equal('attached');
      expect(actions(messagesFromClient)).to.deep.equal([10, 12]);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('attaches after a failed channel ends the detach (RTL4g)', async function () {
      const { client, channel, mock, messagesFromClient } = await connectWithPendingDetach('test-RTL4h-failed');

      const detachResult = channel.detach().then(
        () => null,
        (err: any) => err,
      );
      const attachFuture = channel.attach();
      await flushAsync();

      mock.active_connection!.send_to_client({
        action: 9, // ERROR
        channel: 'test-RTL4h-failed',
        error: { message: 'Channel error', code: 90002, statusCode: 500 },
      });

      expect(await detachResult).to.have.property('code', 90002);
      await attachFuture;
      expect(channel.state).to.equal('attached');
      expect(actions(messagesFromClient)).to.deep.equal([10, 12, 10]);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('rejects the attach when the connection fails while waiting', async function () {
      const { client, channel, mock, messagesFromClient } = await connectWithPendingDetach('test-RTL4h-connfail');

      const detachResult = channel.detach().then(
        () => null,
        (err: any) => err,
      );
      const attachResult = channel.attach().then(
        () => null,
        (err: any) => err,
      );
      await flushAsync();

      mock.active_connection!.send_to_client({
        action: 9, // connection-level ERROR
        error: { message: 'Connection failed', code: 80000, statusCode: 400 },
      });

      expect(await attachResult).to.have.property('code', 80000);
      await detachResult;
      expect(client.connection.state).to.equal('failed');
      expect(channel.state).to.equal('failed');
      expect(actions(messagesFromClient)).to.deep.equal([10, 12]);
    });

    // ably-js-specific: not in the UTS spec
    it('keeps waiting across a transport disconnect, then attaches after the detach completes', async function () {
      const { client, channel, mock, messagesFromClient } = await connectWithPendingDetach('test-RTL4h-disconnect', {
        disconnectedRetryTimeout: 50,
      });

      const detachFuture = channel.detach();
      const attachFuture = channel.attach();
      await flushAsync();

      // Transport drops; the client reconnects and re-sends the pending DETACH (this time the server answers)
      mock.active_connection!.simulate_disconnect();
      await new Promise<void>((resolve) => client.connection.once('connected', resolve));
      await flushAsync();
      expect(actions(messagesFromClient).filter((a) => a === 12).length).to.equal(2);
      expect(actions(messagesFromClient).filter((a) => a === 10).length).to.equal(1);

      mock.active_connection!.send_to_client({ action: 13, channel: 'test-RTL4h-disconnect' });
      await detachFuture;
      await attachFuture;
      expect(channel.state).to.equal('attached');
      expect(actions(messagesFromClient).filter((a) => a === 10).length).to.equal(2);
      client.close();
    });
  });

  /**
   * RTL4c - Successful attach clears errorReason
   *
   * After a channel enters SUSPENDED (with errorReason set from connection
   * failure), reconnecting and re-attaching should clear errorReason.
   *
   * Deviation: ably-js does NOT clear errorReason on successful re-attach.
   * This test documents the deviation.
   */
  // UTS: realtime/unit/RTL4c/clears-error-reason-0
  it('RTL4c - errorReason after successful reattach from suspended', async function () {
    const clock = enableFakeTimers();

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          mock.active_connection!.send_to_client({
            action: 11, // ATTACHED
            channel: msg.channel,
            flags: 0,
          });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
      fallbackHosts: [],
      suspendedRetryTimeout: 2000,
    } as any);
    trackClient(client);

    client.connect();
    for (let i = 0; i < 20; i++) {
      clock.tick(0);
      await flushAsync();
    }
    expect(client.connection.state).to.equal('connected');

    const channel = client.channels.get('test-RTL4c-error-clear');
    await channel.attach();
    expect(channel.state).to.equal('attached');

    // Simulate disconnect — refuse all reconnections to push to suspended
    mock.onConnectionAttempt = (conn) => conn.respond_with_refused();
    mock.active_connection!.simulate_disconnect();

    // Advance through disconnected retries to reach suspended
    for (let i = 0; i < 30; i++) {
      await clock.tickAsync(5000);
      for (let j = 0; j < 10; j++) {
        clock.tick(0);
        await flushAsync();
      }
      if (client.connection.state === 'suspended') break;
    }

    expect(client.connection.state).to.equal('suspended');
    // Channel should be suspended with errorReason set
    expect(channel.state).to.equal('suspended');
    expect(channel.errorReason).to.not.be.null;

    // Allow reconnection to succeed
    mock.onConnectionAttempt = (conn) => {
      mock.active_connection = conn;
      conn.respond_with_connected();
    };

    for (let i = 0; i < 10; i++) {
      await clock.tickAsync(2500);
      for (let j = 0; j < 10; j++) {
        clock.tick(0);
        await flushAsync();
      }
      if (client.connection.state === 'connected') break;
    }

    expect(client.connection.state).to.equal('connected');
    // Wait for channel to reattach
    if (channel.state !== 'attached') {
      await new Promise<void>((resolve) => channel.once('attached', resolve));
    }
    expect(channel.state).to.equal('attached');

    // Deviation: ably-js does NOT clear errorReason on successful re-attach
    // The UTS spec expects errorReason to be null here (RTL4c), but ably-js keeps it.
    expect(channel.errorReason).to.not.be.null;
    client.close();
  });

  /**
   * RTL4i - Attach completes when connection becomes connected
   *
   * When a channel attach is queued while connecting, the ATTACH message
   * is sent and the channel attaches once the connection becomes CONNECTED.
   */
  // UTS: realtime/unit/RTL4i/completes-on-connected-1
  it('RTL4i - attach completes when connection becomes connected', async function () {
    let attachMessageReceived = false;
    let pendingConnection: any = null;

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        pendingConnection = conn;
        // Don't respond — hold in connecting state
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          attachMessageReceived = true;
          mock.active_connection!.send_to_client({
            action: 11, // ATTACHED
            channel: msg.channel,
            flags: 0,
          });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    client.connect();
    await new Promise<void>((resolve) => {
      if (client.connection.state === 'connecting') return resolve();
      client.connection.once('connecting', () => resolve());
    });

    const channel = client.channels.get('test-RTL4i-connected');

    // Start attach while connecting
    const attachFuture = channel.attach();

    await flushAsync();
    expect(channel.state).to.equal('attaching');
    expect(attachMessageReceived).to.equal(false);

    // Complete connection
    mock.active_connection = pendingConnection;
    pendingConnection.respond_with_connected();

    // Wait for attach to complete
    await attachFuture;

    expect(channel.state).to.equal('attached');
    expect(attachMessageReceived).to.equal(true);
    client.close();
  });
});
