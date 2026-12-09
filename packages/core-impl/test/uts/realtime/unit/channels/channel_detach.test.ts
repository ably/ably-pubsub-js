/**
 * UTS: Channel Detach Tests
 *
 * Spec points: RTL4h, RTL5a, RTL5b, RTL5d, RTL5f, RTL5i, RTL5j, RTL5k, RTL5l
 * Source: uts/test/realtime/unit/channels/channel_detach_test.md
 *
 * Tests beyond the UTS spec (ably-js-specific):
 * - RTL4h / RTL5i - interleaved attach and detach requests and the other tests
 *   tagged "ably-js-specific" in the 'interleaved attach and detach' group
 */

import { expect } from 'chai';
import { MockWebSocket } from '../../../mock_websocket';
import { Ably, installMockWebSocket, enableFakeTimers, restoreAll, trackClient, flushAsync } from '../../../helpers';

describe('uts/realtime/unit/channels/channel_detach', function () {
  afterEach(function () {
    restoreAll();
  });

  /**
   * RTL5a - Detach when initialized
   */
  // UTS: realtime/unit/RTL5a/detach-initialized-noop-0
  it('RTL5a - detach from initialized state', async function () {
    const client = new Ably.Realtime({
      key: 'appId.keyId:keySecret',
      autoConnect: false,
      useBinaryProtocol: false,
    });
    trackClient(client);

    const channel = client.channels.get('test-RTL5a-init');
    expect(channel.state).to.equal('initialized');

    await channel.detach();
    client.close();
    expect(channel.state).to.satisfy((s: string) => s === 'initialized' || s === 'detached');
  });

  /**
   * RTL5a - Detach when already detached is no-op
   */
  // UTS: realtime/unit/RTL5a/detach-already-detached-noop-1
  it('RTL5a - detach when already detached is no-op', async function () {
    let detachMessageCount = 0;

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
        if (msg.action === 12) {
          // DETACH
          detachMessageCount++;
          mock.active_connection!.send_to_client({
            action: 13, // DETACHED
            channel: msg.channel,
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

    const channel = client.channels.get('test-RTL5a-detached');
    await channel.attach();
    await channel.detach();
    expect(channel.state).to.equal('detached');
    expect(detachMessageCount).to.equal(1);

    // Second detach should be no-op
    await channel.detach();
    client.close();
    expect(channel.state).to.equal('detached');
    expect(detachMessageCount).to.equal(1);
  });

  /**
   * RTL5i - Concurrent detach while detaching waits for completion
   */
  // UTS: realtime/unit/RTL5i/detach-while-detaching-0
  it('RTL5i - concurrent detach while detaching', async function () {
    let detachMessageCount = 0;
    let pendingDetachChannel: string | null = null;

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
        if (msg.action === 12) {
          // DETACH
          detachMessageCount++;
          pendingDetachChannel = msg.channel;
          // Don't respond — let test control timing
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

    const channel = client.channels.get('test-RTL5i');
    await channel.attach();

    // Start first detach
    const detach1 = channel.detach();

    // Wait for detaching state
    await new Promise<void>((resolve) => {
      if (channel.state === 'detaching') return resolve();
      channel.once('detaching', () => resolve());
    });

    // Start second detach while detaching
    const detach2 = channel.detach();

    // Now respond with DETACHED
    mock.active_connection!.send_to_client({
      action: 13, // DETACHED
      channel: pendingDetachChannel!,
    });

    await detach1;
    await detach2;

    client.close();
    expect(channel.state).to.equal('detached');
    expect(detachMessageCount).to.equal(1);
  });

  /**
   * RTL5b - Detach from failed state results in error
   */
  // UTS: realtime/unit/RTL5b/detach-failed-errors-0
  it('RTL5b - detach from failed state errors', async function () {
    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          mock.active_connection!.send_to_client({
            action: 9, // ERROR
            channel: msg.channel,
            error: {
              message: 'Channel denied',
              code: 40160,
              statusCode: 401,
            },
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

    const channel = client.channels.get('test-RTL5b');

    // Attach fails → channel enters FAILED
    try {
      await channel.attach();
    } catch (err) {
      // Expected
    }
    expect(channel.state).to.equal('failed');

    // Detach from FAILED should throw
    try {
      await channel.detach();
      expect.fail('Expected detach to throw');
    } catch (err: any) {
      expect(err).to.not.be.null;
      expect(err.code).to.equal(90001);
    }
    client.close();
    expect(channel.state).to.equal('failed');
  });

  /**
   * RTL5j - Detach from suspended transitions to detached immediately
   */
  // UTS: realtime/unit/RTL5j/detach-suspended-to-detached-0
  it('RTL5j - detach from suspended is immediate', async function () {
    let detachMessageCount = 0;

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 10) {
          // ATTACH
          // Don't respond — let it timeout
        }
        if (msg.action === 12) {
          // DETACH
          detachMessageCount++;
        }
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

    client.connect();
    for (let i = 0; i < 20; i++) {
      clock.tick(0);
      await flushAsync();
    }

    const channel = client.channels.get('test-RTL5j');

    // Start attach (will timeout)
    const attachPromise = channel.attach().catch(() => {});

    for (let i = 0; i < 10; i++) {
      clock.tick(0);
      await flushAsync();
    }

    // Advance past timeout
    await clock.tickAsync(150);
    await attachPromise;

    expect(channel.state).to.equal('suspended');

    // Detach from suspended should be immediate
    await channel.detach();
    client.close();
    expect(channel.state).to.equal('detached');
    expect(detachMessageCount).to.equal(0); // No DETACH message sent
  });

  /**
   * RTL5d - Normal detach flow
   */
  // UTS: realtime/unit/RTL5d/normal-detach-flow-0
  it('RTL5d - normal detach flow', async function () {
    let capturedDetachMsg: any = null;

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
        if (msg.action === 12) {
          // DETACH
          capturedDetachMsg = msg;
          mock.active_connection!.send_to_client({
            action: 13, // DETACHED
            channel: msg.channel,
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

    const channel = client.channels.get('test-RTL5d');
    await channel.attach();

    let stateDuringDetach: string | null = null;
    channel.once('detaching', () => {
      stateDuringDetach = channel.state;
    });

    await channel.detach();

    client.close();
    expect(stateDuringDetach).to.equal('detaching');
    expect(channel.state).to.equal('detached');
    expect(capturedDetachMsg).to.not.be.null;
    expect(capturedDetachMsg.action).to.equal(12);
    expect(capturedDetachMsg.channel).to.equal('test-RTL5d');
  });

  /**
   * RTL5f - Detach timeout returns to previous state
   */
  // UTS: realtime/unit/RTL5f/timeout-returns-previous-state-0
  it('RTL5f - detach timeout returns to attached', async function () {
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
        if (msg.action === 12) {
          // DETACH
          // Don't respond — simulate timeout
        }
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

    client.connect();
    for (let i = 0; i < 20; i++) {
      clock.tick(0);
      await flushAsync();
    }

    const channel = client.channels.get('test-RTL5f');
    await channel.attach();
    expect(channel.state).to.equal('attached');

    // Start detach (will timeout)
    let detachError: any = null;
    const detachPromise = channel.detach().catch((err: any) => {
      detachError = err;
    });

    for (let i = 0; i < 10; i++) {
      clock.tick(0);
      await flushAsync();
    }

    // Advance past timeout
    await clock.tickAsync(150);
    await detachPromise;

    // Should return to attached state
    expect(channel.state).to.equal('attached');
    expect(detachError).to.not.be.null;
  });

  /**
   * RTL5k - ATTACHED received while detaching sends new DETACH
   */
  // UTS: realtime/unit/RTL5k/attached-while-detaching-0
  it('RTL5k - ATTACHED while detaching triggers new DETACH', async function () {
    let detachMessageCount = 0;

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
        if (msg.action === 12) {
          // DETACH
          detachMessageCount++;
          if (detachMessageCount === 1) {
            // First DETACH: respond with ATTACHED (simulating race condition)
            mock.active_connection!.send_to_client({
              action: 11, // ATTACHED
              channel: msg.channel,
              flags: 0,
            });
          } else {
            // Second DETACH: respond normally
            mock.active_connection!.send_to_client({
              action: 13, // DETACHED
              channel: msg.channel,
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

    const channel = client.channels.get('test-RTL5k');
    await channel.attach();

    await channel.detach();
    client.close();
    expect(channel.state).to.equal('detached');
    expect(detachMessageCount).to.equal(2); // Two DETACH messages sent
  });

  /**
   * RTL5l - Detach when connection not connected transitions immediately
   */
  // UTS: realtime/unit/RTL5l/detach-not-connected-immediate-0
  it('RTL5l - detach when disconnected is immediate', async function () {
    let detachMessageCount = 0;
    let pendingConnection: any = null;

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        pendingConnection = conn;
        // Don't respond — hold in connecting state
      },
      onMessageFromClient: (msg) => {
        if (msg.action === 12) {
          // DETACH
          detachMessageCount++;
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

    const channel = client.channels.get('test-RTL5l');

    // Start attach while connecting
    const attachPromise = channel.attach();

    await flushAsync();
    expect(channel.state).to.equal('attaching');

    // Now detach — should transition immediately since not connected
    await channel.detach();
    client.close();
    expect(channel.state).to.equal('detached');
    expect(detachMessageCount).to.equal(0);
  });

  /**
   * RTL5l - Detach ATTACHED channel when connection disconnected
   */
  // UTS: realtime/unit/RTL5l/detach-attached-when-disconnected-1
  it('RTL5l - detach attached channel when disconnected is immediate', async function () {
    let detachMessageCount = 0;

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
        if (msg.action === 12) {
          // DETACH
          detachMessageCount++;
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

    const channel = client.channels.get('test-RTL5l-attached');
    await channel.attach();
    expect(channel.state).to.equal('attached');

    // Disconnect the transport
    mock.onConnectionAttempt = (_conn) => {
      // Don't respond — hold in connecting
    };
    mock.active_connection!.simulate_disconnect();
    await new Promise<void>((resolve) => client.connection.once('disconnected', resolve));

    // Now detach while disconnected
    detachMessageCount = 0;
    await channel.detach();

    expect(channel.state).to.equal('detached');
    expect(detachMessageCount).to.equal(0); // No DETACH message sent
    client.close();
  });

  /**
   * RTL5 - Detach emits state change events
   */
  // UTS: realtime/unit/RTL5/detach-state-change-events-0
  it('RTL5 - detach emits state change events', async function () {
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
        if (msg.action === 12) {
          // DETACH
          mock.active_connection!.send_to_client({
            action: 13, // DETACHED
            channel: msg.channel,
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

    const channel = client.channels.get('test-RTL5-events');
    await channel.attach();

    const stateChanges: any[] = [];
    channel.on((change: any) => {
      stateChanges.push(change);
    });

    await channel.detach();

    client.close();
    expect(stateChanges.length).to.be.at.least(2);
    expect(stateChanges[0].current).to.equal('detaching');
    expect(stateChanges[0].previous).to.equal('attached');
    expect(stateChanges[1].current).to.equal('detached');
    expect(stateChanges[1].previous).to.equal('detaching');
  });

  /**
   * RTL5i - Detach while attaching waits then detaches
   *
   * Calling detach while an attach is pending should wait for the attach
   * to complete and then perform the detach. The DETACH must not be sent
   * while the ATTACH is still pending: the server's ATTACHED would then
   * arrive while detaching (RTL5k re-sends DETACH) and the extra DETACHED
   * reply could be mistaken for a server-initiated detach (RTL13).
   */
  // UTS: realtime/unit/RTL5i/detach-while-attaching-1
  it('RTL5i - detach while attaching waits then detaches', async function () {
    const messagesFromClient: any[] = [];

    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg) => {
        messagesFromClient.push({ ...msg });
        if (msg.action === 10) {
          // ATTACH — delay response
        } else if (msg.action === 12) {
          // DETACH
          mock.active_connection!.send_to_client({
            action: 13, // DETACHED
            channel: msg.channel,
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

    const channel = client.channels.get('test-RTL5i-attaching');
    const states: string[] = [];
    channel.on((change: any) => states.push(change.current));

    const attachFuture = channel.attach();

    // Wait for attaching state
    await new Promise<void>((resolve) => {
      if (channel.state === 'attaching') return resolve();
      channel.once('attaching', () => resolve());
    });

    // Start detach while attaching — it waits for the attach to finish
    const detachFuture = channel.detach();
    await flushAsync();

    // Only the ATTACH has been sent; the channel is still attaching
    expect(channel.state).to.equal('attaching');
    expect(messagesFromClient.filter((m) => m.action === 10 || m.action === 12).map((m) => m.action)).to.deep.equal([
      10,
    ]);

    // Send ATTACHED response — attach completes, then the DETACH is sent
    mock.active_connection!.send_to_client({
      action: 11, // ATTACHED
      channel: 'test-RTL5i-attaching',
      flags: 0,
    });

    // Both operations succeed
    await attachFuture;
    await detachFuture;

    expect(channel.state).to.equal('detached');
    // Should have: ATTACH, DETACH
    const relevantMessages = messagesFromClient.filter((m) => m.action === 10 || m.action === 12);
    expect(relevantMessages.length).to.equal(2);
    expect(relevantMessages[0].action).to.equal(10); // ATTACH
    expect(relevantMessages[1].action).to.equal(12); // DETACH
    expect(states).to.deep.equal(['attaching', 'attached', 'detaching', 'detached']);
    client.close();
  });

  /**
   * RTL4h / RTL5i / RTL5k - Interleaved attach and detach requests
   *
   * A detach that waits for a pending attach (RTL5i) and an attach that waits
   * for a pending detach (RTL4h) must leave the channel in the state the last
   * request asked for, and must not send a second DETACH that would come back
   * as a DETACHED while a later attach is pending (RTL13, RTL5k).
   *
   * Source: realtime/unit/RTL5i/attach-detach-attach-2 in uts/realtime/unit/channels/channel_detach.md;
   * the other tests in this group are ably-js-specific
   */
  describe('RTL4h / RTL5i - interleaved attach and detach', function () {
    const ATTACH = 10;
    const ATTACHED = 11;
    const DETACH = 12;
    const DETACHED = 13;
    const wireNames: Record<number, string> = { [ATTACH]: 'ATTACH', [DETACH]: 'DETACH' };

    interface ServerScript {
      answerAttach: boolean;
      answerDetach: boolean;
    }

    // Connects a client to a mock server that answers every ATTACH with ATTACHED and
    // every DETACH with DETACHED (like the real server), unless told otherwise. Tests
    // that need to control the replies set the script flags to false and reply by hand.
    async function connect(channelName: string, script: Partial<ServerScript> = {}, clientOpts = {}, clock?: any) {
      const serverScript: ServerScript = { answerAttach: true, answerDetach: true, ...script };
      const wire: string[] = [];
      const mock = new MockWebSocket({
        onConnectionAttempt: (conn) => {
          mock.active_connection = conn;
          conn.respond_with_connected();
        },
        onMessageFromClient: (msg) => {
          if (!wireNames[msg.action]) return;
          wire.push(wireNames[msg.action]);
          if (msg.action === ATTACH && serverScript.answerAttach) {
            mock.active_connection!.send_to_client({ action: ATTACHED, channel: msg.channel, flags: 0 });
          } else if (msg.action === DETACH && serverScript.answerDetach) {
            mock.active_connection!.send_to_client({ action: DETACHED, channel: msg.channel });
          }
        },
      });
      installMockWebSocket(mock.constructorFn);

      const client = new Ably.Realtime({
        key: 'appId.keyId:keySecret',
        autoConnect: false,
        useBinaryProtocol: false,
        ...clientOpts,
      });
      trackClient(client);
      client.connect();
      if (clock) {
        for (let i = 0; i < 20; i++) {
          clock.tick(0);
          await flushAsync();
        }
      } else {
        await new Promise<void>((resolve) => client.connection.once('connected', resolve));
      }

      const channel = client.channels.get(channelName);
      const states: string[] = [];
      const reasons: Record<string, any> = {};
      channel.on((change: any) => {
        states.push(change.current);
        if (change.reason) reasons[change.current] = change.reason;
      });
      return { client, channel, mock, wire, states, reasons, serverScript };
    }

    // Settles to null on success or to the error on failure, so a test can await it
    // without an unhandled rejection
    const settle = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (err: any) => err,
      );

    // Number of listeners currently registered on the channel's internal state emitter
    const internalListenerCount = (channel: any) => {
      const e = channel.internalStateChanges;
      const nested = (rec: Record<string, any[]>) => Object.values(rec).reduce((n, list) => n + list.length, 0);
      return e.any.length + e.anyOnce.length + nested(e.events) + nested(e.eventsOnce);
    };

    // UTS: realtime/unit/RTL5i/attach-detach-attach-2
    // The spec accepts either [ATTACH] or [ATTACH, DETACH, ATTACH]; asserting exactly [ATTACH], the
    // superseded detach (90000) and the exact states is ably-js-specific
    it('RTL5i - attach, detach, attach: no DETACH is sent and the channel ends attached', async function () {
      const { client, channel, wire, states } = await connect('test-RTL5i-adda');
      const baseline = internalListenerCount(channel);

      const attach1 = settle(channel.attach());
      const detach = settle(channel.detach());
      const attach3 = settle(channel.attach());
      const [attach1Err, detachErr, attach3Err]: any[] = await Promise.all([attach1, detach, attach3]);
      await flushAsync();
      await flushAsync();

      // No suspended state and no DETACH frame: the server answers every DETACH, so a DETACH sent here
      // would come back as a DETACHED that suspends the channel while it is attaching again
      expect(states).to.not.include('suspended');
      expect(wire.filter((w) => w === 'DETACH')).to.have.length(0);

      expect(attach1Err).to.equal(null);
      expect(attach3Err).to.equal(null);
      expect(detachErr).to.have.property('code', 90000);
      expect(detachErr).to.have.property('statusCode', 409);

      expect(channel.state).to.equal('attached');
      expect(wire).to.deep.equal(['ATTACH']);
      expect(states).to.deep.equal(['attaching', 'attached']);
      expect(internalListenerCount(channel)).to.equal(baseline);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('RTL4h - detach, attach, detach, attach from attached: all four resolve and the channel ends attached', async function () {
      const { client, channel, wire, states } = await connect('test-RTL4h-dada');
      await channel.attach();
      wire.length = 0;
      states.length = 0;
      const baseline = internalListenerCount(channel);

      const results = [
        settle(channel.detach()),
        settle(channel.attach()),
        settle(channel.detach()),
        settle(channel.attach()),
      ];
      const errs = await Promise.all(results);
      await flushAsync();

      expect(errs).to.deep.equal([null, null, null, null]);
      expect(channel.state).to.equal('attached');
      expect(wire).to.deep.equal(['DETACH', 'ATTACH']);
      expect(states).to.deep.equal(['detaching', 'detached', 'attaching', 'attached']);
      expect(internalListenerCount(channel)).to.equal(baseline);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('RTL5i - attach, detach, attach, detach from initialized: all four resolve and the channel ends detached', async function () {
      const { client, channel, wire, states } = await connect('test-RTL5i-adad');

      const errs = await Promise.all([
        settle(channel.attach()),
        settle(channel.detach()),
        settle(channel.attach()),
        settle(channel.detach()),
      ]);
      await flushAsync();

      expect(errs).to.deep.equal([null, null, null, null]);
      expect(channel.state).to.equal('detached');
      expect(wire).to.deep.equal(['ATTACH', 'DETACH']);
      expect(states).to.deep.equal(['attaching', 'attached', 'detaching', 'detached']);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('RTL5i - attach timeout while a detach waits: suspended, detach completes', async function () {
      const clock = enableFakeTimers();
      const { client, channel, wire, states, reasons } = await connect(
        'test-RTL5i-timeout',
        { answerAttach: false },
        { realtimeRequestTimeout: 100 },
        clock,
      );

      const attach = settle(channel.attach());
      const detach = settle(channel.detach());
      await flushAsync();
      expect(channel.state).to.equal('attaching');

      await clock.tickAsync(150); // past realtimeRequestTimeout (RTL4f)

      const attachErr: any = await attach;
      expect(attachErr).to.have.property('code', 90007);
      expect(reasons.suspended).to.have.property('code', 90007);
      expect(await detach).to.equal(null); // RTL5j: detaching a suspended channel completes at once
      expect(channel.state).to.equal('detached');
      expect(states).to.deep.equal(['attaching', 'suspended', 'detached']);
      expect(wire).to.deep.equal(['ATTACH']);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('RTL5f - detach timeout after a deferred detach: one DETACH, channel attached again', async function () {
      const clock = enableFakeTimers();
      const { client, channel, mock, wire } = await connect(
        'test-RTL5i-detach-timeout',
        { answerAttach: false, answerDetach: false },
        { realtimeRequestTimeout: 100 },
        clock,
      );
      const baseline = internalListenerCount(channel);

      const attach = settle(channel.attach());
      const detach = settle(channel.detach());
      await flushAsync();
      mock.active_connection!.send_to_client({ action: ATTACHED, channel: 'test-RTL5i-detach-timeout', flags: 0 });
      await flushAsync();
      expect(await attach).to.equal(null);
      expect(channel.state).to.equal('detaching');
      expect(wire).to.deep.equal(['ATTACH', 'DETACH']);

      await clock.tickAsync(150); // the DETACH is never answered; RTL5f returns the channel to attached

      const detachErr: any = await detach;
      expect(detachErr).to.have.property('code', 90007);
      expect(channel.state).to.equal('attached');
      expect(wire).to.deep.equal(['ATTACH', 'DETACH']); // still exactly one DETACH
      expect(internalListenerCount(channel)).to.equal(baseline);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('RTL4h - decode failure recovery during a detach that times out re-attaches', async function () {
      const clock = enableFakeTimers();
      const { client, channel, wire, states } = await connect(
        'test-RTL4h-recovery-timeout',
        { answerDetach: false },
        { realtimeRequestTimeout: 100 },
        clock,
      );
      await channel.attach();
      wire.length = 0;

      const detach = settle(channel.detach());
      await flushAsync();
      expect(channel.state).to.equal('detaching');
      (channel as any)._startDecodeFailureRecovery(new Ably.ErrorInfo('decode failed', 40018, 400));
      await flushAsync();
      expect((channel as any)._lastPayload.decodeFailureRecoveryInProgress).to.equal(true);
      expect(wire).to.deep.equal(['DETACH']); // the recovery ATTACH waits for the detach

      await clock.tickAsync(150); // the DETACH is never answered; RTL5f returns the channel to attached
      await flushAsync();

      expect(await detach).to.have.property('code', 90007);
      expect(wire).to.deep.equal(['DETACH', 'ATTACH']); // the recovery still re-attaches
      expect(channel.state).to.equal('attached');
      expect(states.slice(-4)).to.deep.equal(['detaching', 'attached', 'attaching', 'attached']);
      expect((channel as any)._lastPayload.decodeFailureRecoveryInProgress).to.equal(false);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('RTL4h - decode failure recovery during a detach that succeeds is cancelled', async function () {
      const clock = enableFakeTimers();
      const { client, channel, mock, wire } = await connect(
        'test-RTL4h-recovery-detached',
        { answerDetach: false },
        { realtimeRequestTimeout: 100 },
        clock,
      );
      await channel.attach();
      wire.length = 0;

      const detach = settle(channel.detach());
      await flushAsync();
      (channel as any)._startDecodeFailureRecovery(new Ably.ErrorInfo('decode failed', 40018, 400));
      await flushAsync();
      mock.active_connection!.send_to_client({ action: DETACHED, channel: 'test-RTL4h-recovery-detached' });
      await flushAsync();
      await clock.tickAsync(150);
      await flushAsync();

      expect(await detach).to.equal(null);
      expect(channel.state).to.equal('detached');
      expect(wire).to.deep.equal(['DETACH']); // a successful detach cancels the recovery
      expect((channel as any)._lastPayload.decodeFailureRecoveryInProgress).to.equal(false);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('RTL5l - detach while attaching with the connection not connected detaches immediately', async function () {
      const { client, channel, mock, wire } = await connect(
        'test-RTL5l-attaching',
        { answerAttach: false },
        { disconnectedRetryTimeout: 60000 },
      );

      const attach = settle(channel.attach());
      await flushAsync();
      expect(channel.state).to.equal('attaching');

      // disconnected: the pending ATTACH will be re-sent on reconnect, but a detach does not wait for it
      mock.active_connection!.simulate_disconnect();
      await new Promise<void>((resolve) => {
        if (client.connection.state === 'disconnected') return resolve();
        client.connection.once('disconnected', () => resolve());
      });

      expect(await settle(channel.detach())).to.equal(null);
      expect(channel.state).to.equal('detached');
      expect(await attach).to.not.equal(null); // the attach is ended by the channel going detached
      expect(wire).to.deep.equal(['ATTACH']);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('RTL5i - connection failure while a detach waits for the attach rejects both calls', async function () {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const { client, channel, mock, wire } = await connect('test-RTL5i-connfail', { answerAttach: false });

        const attach = settle(channel.attach());
        const detach = settle(channel.detach());
        await flushAsync();

        mock.active_connection!.send_to_client({
          action: 9, // connection-level ERROR
          error: { message: 'Connection failed', code: 80000, statusCode: 400 },
        });
        await flushAsync();
        await flushAsync();

        expect(await attach).to.have.property('code', 80000);
        const detachErr: any = await detach;
        expect(detachErr).to.not.equal(null);
        // RTL5b: once the attach has failed the waiting detach finds the channel failed
        expect(detachErr).to.have.property('code', 90001);
        expect(client.connection.state).to.equal('failed');
        expect(channel.state).to.equal('failed');
        expect(wire).to.deep.equal(['ATTACH']);
        await flushAsync();
        expect(unhandled).to.deep.equal([]);
      } finally {
        process.removeListener('unhandledRejection', onUnhandled);
      }
    });

    // ably-js-specific: not in the UTS spec
    it('RTL5i - three detach calls while detaching send a single DETACH', async function () {
      const { client, channel, mock, wire } = await connect('test-RTL5i-dup-detaching', { answerDetach: false });
      await channel.attach();
      wire.length = 0;

      const detaches = [settle(channel.detach()), settle(channel.detach()), settle(channel.detach())];
      await flushAsync();
      expect(channel.state).to.equal('detaching');
      mock.active_connection!.send_to_client({ action: DETACHED, channel: 'test-RTL5i-dup-detaching' });

      expect(await Promise.all(detaches)).to.deep.equal([null, null, null]);
      expect(channel.state).to.equal('detached');
      expect(wire).to.deep.equal(['DETACH']);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('RTL5i - two detach calls while attaching send a single DETACH', async function () {
      const { client, channel, mock, wire } = await connect('test-RTL5i-dup-attaching', { answerAttach: false });

      const attach = settle(channel.attach());
      const detaches = [settle(channel.detach()), settle(channel.detach())];
      await flushAsync();
      mock.active_connection!.send_to_client({ action: ATTACHED, channel: 'test-RTL5i-dup-attaching', flags: 0 });

      expect(await attach).to.equal(null);
      expect(await Promise.all(detaches)).to.deep.equal([null, null]);
      expect(channel.state).to.equal('detached');
      expect(wire).to.deep.equal(['ATTACH', 'DETACH']);
      client.close();
    });

    // ably-js-specific: not in the UTS spec
    it('RTL5i - an attached listener that calls attach() supersedes the waiting detach', async function () {
      const { client, channel, mock, wire, states } = await connect('test-RTL5i-listener', { answerAttach: false });
      const baseline = internalListenerCount(channel);

      const attach1 = settle(channel.attach());
      await new Promise<void>((resolve) =>
        channel.state === 'attaching' ? resolve() : channel.once('attaching', () => resolve()),
      );
      const detach = settle(channel.detach());

      // A public listener, called when the channel becomes attached, that calls attach() again
      // while the detach is still waiting for the pending attach
      let listenerAttach: Promise<unknown> | undefined;
      channel.once('attached', () => {
        listenerAttach = settle(channel.attach());
      });

      await flushAsync();
      mock.active_connection!.send_to_client({ action: ATTACHED, channel: 'test-RTL5i-listener', flags: 0 });

      const [attach1Err, detachErr]: any[] = await Promise.all([attach1, detach]);
      expect(listenerAttach).to.not.equal(undefined);
      const listenerAttachErr = await listenerAttach;
      await flushAsync();
      await flushAsync();

      // The server answers every DETACH, so a DETACH sent here would suspend the channel
      expect(states).to.not.include('suspended');
      expect(wire).to.deep.equal(['ATTACH']);

      expect(attach1Err).to.equal(null);
      expect(listenerAttachErr).to.equal(null);
      expect(detachErr).to.have.property('code', 90000);
      expect(detachErr).to.have.property('statusCode', 409);

      expect(channel.state).to.equal('attached');
      expect(states).to.deep.equal(['attaching', 'attached']);
      expect(internalListenerCount(channel)).to.equal(baseline);
      client.close();
    });
  });

  /**
   * RTL5k - ATTACHED received while detached sends DETACH
   */
  // UTS: realtime/unit/RTL5k/attached-while-detached-1
  it('RTL5k - ATTACHED while detached sends DETACH', async function () {
    let detachMessageCount = 0;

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
        if (msg.action === 12) {
          // DETACH
          detachMessageCount++;
          mock.active_connection!.send_to_client({
            action: 13, // DETACHED
            channel: msg.channel,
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

    const channel = client.channels.get('test-RTL5k-detached');
    await channel.attach();
    await channel.detach();
    expect(channel.state).to.equal('detached');
    expect(detachMessageCount).to.equal(1);

    // Server unexpectedly sends ATTACHED while detached
    mock.active_connection!.send_to_client({
      action: 11, // ATTACHED
      channel: 'test-RTL5k-detached',
      flags: 0,
    });

    await flushAsync();

    expect(detachMessageCount).to.equal(2);
    expect(channel.state).to.equal('detached');
    client.close();
  });

  /**
   * RTL5 - Detach from ATTACHED while connection not connected
   *
   * Per RTL5l, if the connection state is anything other than CONNECTED and
   * none of the preceding channel state conditions apply, the channel
   * transitions immediately to DETACHED without sending a DETACH message.
   * This test specifically covers the case where a channel is ATTACHED
   * (not just ATTACHING) and connection drops to connecting.
   */
  // ably-js-specific: not in the UTS spec (a variant of realtime/unit/RTL5l/detach-attached-when-disconnected-1)
  it('RTL5 - detach from attached when connection disconnected', async function () {
    let detachMessageCount = 0;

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
        if (msg.action === 12) {
          // DETACH
          detachMessageCount++;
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

    const channel = client.channels.get('test-RTL5-disconnected');
    await channel.attach();
    expect(channel.state).to.equal('attached');

    // Disconnect the connection (don't respond to reconnect)
    mock.onConnectionAttempt = (_conn) => {
      // Don't respond — hold in connecting
    };
    mock.active_connection!.simulate_disconnect();

    // Wait for disconnected state
    await new Promise<void>((resolve) => {
      if (client.connection.state !== 'connected') return resolve();
      client.connection.once('disconnected', resolve);
    });

    // Detach while connection is not connected
    await channel.detach();
    expect(channel.state).to.equal('detached');
    client.close();
  });
});
