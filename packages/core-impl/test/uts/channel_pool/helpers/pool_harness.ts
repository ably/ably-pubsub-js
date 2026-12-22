/**
 * The channel pool test harness.
 *
 * Source: uts/channel_pool/helpers/pool_harness.md
 *
 * The UTS builds the pool through an SDK-internal client factory. In ably-js that seam is the
 * DefaultRealtimeChannelPool constructor, which takes the function that creates pool client `i`.
 * The mock's `onMessageFromClient` already receives the connection a message arrived on, and a
 * PendingWSConnection injects on its own connection, which are the two mock capabilities the
 * harness relies on.
 *
 * Renderings of the harness pseudocode:
 * - `conn.respond_with_success(CONNECTED)` is `conn.respond_with_connected({...})` in this mock.
 * - `has_channel(client, name)` reads `client.channels.all`, which does not create the channel.
 */

import { expect } from 'chai';
import { MockWebSocket, PendingWSConnection } from '../../mock_websocket';
import { Ably, installMockWebSocket, trackClient, pollUntil } from '../../helpers';
import { DefaultRealtimeChannelPool, poolClientLogContext } from '../../../../../server/src/channel-pool';

export const MESSAGE = 15;
export const ACK = 1;
export const ERROR = 9;
export const ATTACH = 10;
export const ANNOTATION = 21;

export const FATAL_ERROR = { code: 40101, statusCode: 401, message: 'Invalid credentials' };

export interface Sent {
  client: number;
  msg: any;
}

export interface Harness {
  pool: DefaultRealtimeChannelPool;
  /** Pool clients, in index order, as the factory created them. */
  clients: any[];
  /** The latest connection attempt of each client. */
  connections: Map<number, PendingWSConnection>;
  /** The client index of every connection attempt, in order. */
  attempts: number[];
  sent: Sent[];
  /** Clients whose connection attempts are refused. */
  refuse: Set<number>;
  /** Clients whose connection attempts are answered with a fatal ERROR. */
  reject: Set<number>;
  /** Clients whose connection attempts get no response until `releaseHeld()`. */
  hold: Set<number>;
  held: Map<number, PendingWSConnection>;
  /** While true, ACKs are queued until `releaseAcks()`. */
  holdAcks: boolean;
  pendingAcks: (() => void)[];
}

export interface SetupOptions {
  size?: number;
  failedRetryTimeout?: number;
  queueMessages?: boolean;
  logLevel?: number;
  logHandler?: (msg: string, level: number) => void;
}

export function clientIndex(conn: PendingWSConnection): number {
  return Number(conn.url.searchParams.get('poolClient'));
}

function connectedMessage(index: number) {
  return { connectionId: `connection-${index}`, connectionDetails: { connectionKey: `connection-key-${index}` } };
}

export function setupPool(options: SetupOptions = {}): Harness {
  // logLevel defaults to 0 rather than the client default, so that tests which fail clients on purpose
  // do not write their errors to the console.
  const { queueMessages = true, logLevel = 0, logHandler, ...poolOptions } = options;
  const harness: Harness = {
    pool: null as unknown as DefaultRealtimeChannelPool,
    clients: [],
    connections: new Map(),
    attempts: [],
    sent: [],
    refuse: new Set(),
    reject: new Set(),
    hold: new Set(),
    held: new Map(),
    holdAcks: false,
    pendingAcks: [],
  };

  const mock = new MockWebSocket({
    onConnectionAttempt: (conn) => {
      const i = clientIndex(conn);
      harness.attempts.push(i);
      harness.connections.set(i, conn);
      if (harness.reject.has(i)) {
        conn.respond_with_error({ action: ERROR, error: FATAL_ERROR });
      } else if (harness.refuse.has(i)) {
        conn.respond_with_refused();
      } else if (harness.hold.has(i)) {
        harness.held.set(i, conn);
      } else {
        conn.respond_with_connected(connectedMessage(i));
      }
    },
    onMessageFromClient: (msg, conn) => {
      const i = clientIndex(conn!);
      harness.sent.push({ client: i, msg });
      if (msg.action === MESSAGE || msg.action === ANNOTATION) {
        const items = msg.messages ?? msg.annotations;
        const ack = () =>
          conn!.send_to_client({
            action: ACK,
            msgSerial: msg.msgSerial,
            count: 1,
            res: [{ serials: items.map((_: unknown, n: number) => `serial-${i}-${n}`) }],
          });
        if (harness.holdAcks) {
          harness.pendingAcks.push(ack);
        } else {
          ack();
        }
      }
    },
  });
  installMockWebSocket(mock.constructorFn);

  harness.pool = new DefaultRealtimeChannelPool(
    (index) => {
      const client = new Ably.Realtime({
        key: 'appId.keyId:keySecret',
        useBinaryProtocol: false,
        queueMessages,
        logLevel,
        ...(logHandler ? { logHandler } : {}),
        logContext: poolClientLogContext(index),
        transportParams: { poolClient: index },
      } as any);
      trackClient(client);
      harness.clients.push(client);
      return client as any;
    },
    poolOptions,
    { logLevel, logHandler },
  );
  return harness;
}

export function releaseAcks(harness: Harness): void {
  harness.pendingAcks.splice(0).forEach((ack) => ack());
}

export function releaseHeld(harness: Harness, i: number): void {
  harness.hold.delete(i);
  harness.held.get(i)!.respond_with_connected(connectedMessage(i));
}

export function clientsFor(harness: Harness, channelName: string): number[] {
  return harness.sent.filter((s) => s.msg.action === MESSAGE && s.msg.channel === channelName).map((s) => s.client);
}

export function attemptsOf(harness: Harness, i: number): number {
  return harness.attempts.filter((a) => a === i).length;
}

export async function disconnectClient(harness: Harness, i: number): Promise<void> {
  harness.refuse.add(i);
  harness.connections.get(i)!.simulate_disconnect();
  await pollUntil(() => harness.clients[i].connection.state === 'disconnected');
}

export async function failClient(harness: Harness, i: number): Promise<void> {
  harness.reject.add(i);
  harness.connections.get(i)!.send_to_client_and_close({ action: ERROR, error: FATAL_ERROR });
  await pollUntil(() => harness.clients[i].connection.state === 'failed');
}

export async function reconnectClient(harness: Harness, i: number): Promise<void> {
  harness.refuse.delete(i);
  harness.reject.delete(i);
  harness.clients[i].connection.connect();
  await pollUntil(() => harness.clients[i].connection.state === 'connected');
}

/**
 * The number of reconnects the pool has scheduled and neither run nor cancelled. The pool schedules them with
 * the global setTimeout, which the suite's fake clock does not reach, so this reads the pool's own record of
 * them, as pool_harness.md allows.
 */
export function pendingReconnects(harness: Harness): number {
  const clients: { failedRetryTimer: unknown }[] = (harness.pool as any).clients;
  return clients.filter((client) => client.failedRetryTimer !== null).length;
}

export function hasChannel(client: any, channelName: string): boolean {
  return Object.prototype.hasOwnProperty.call(client.channels.all, channelName);
}

/** The UTS's `AWAIT promise FAILS WITH error`. */
export async function expectRejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  expect.fail('Expected the promise to reject');
}

/** The UTS's `operation FAILS WITH error`, for a synchronous operation. */
export function expectThrow(fn: () => unknown): any {
  try {
    fn();
  } catch (err) {
    return err;
  }
  expect.fail('Expected the call to throw');
}
