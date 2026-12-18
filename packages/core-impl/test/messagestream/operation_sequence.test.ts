/**
 * Tests for MessageOperation.sequence on the channel methods that mutate a
 * message: the sequence is sent as the new version's version.sequence, over
 * realtime and over HTTP.
 *
 * Source: the server behaviour in AITDR-040, which the message stream relies on.
 */

import { expect } from 'chai';
import { MockWebSocket } from '../uts/mock_websocket';
import { MockHttpClient } from '../uts/mock_http';
import { Ably, installMockWebSocket, installMockHttp, restoreAll, trackClient } from '../uts/helpers';

// typed loosely, as a literal's op would widen to string
const PATCHES: any = { extras: { headers: [{ op: 'set', key: 'status', value: 'done' }] } };

describe('messagestream/operation_sequence', function () {
  afterEach(function () {
    restoreAll();
  });

  async function realtimeChannel() {
    const sent: any[] = [];
    const mock = new MockWebSocket({
      onConnectionAttempt: (conn) => {
        mock.active_connection = conn;
        conn.respond_with_connected();
      },
      onMessageFromClient: (msg, conn) => {
        if (msg.action === 15) {
          sent.push(msg);
          conn!.send_to_client({ action: 1, msgSerial: msg.msgSerial, count: 1, res: [{ serials: ['vs-1'] }] });
        }
      },
    });
    installMockWebSocket(mock.constructorFn);

    const client = new Ably.Realtime({ key: 'appId.keyId:keySecret', autoConnect: false, useBinaryProtocol: false });
    trackClient(client);
    client.connect();
    await new Promise<void>((resolve) => client.connection.once('connected', resolve));
    const channel = client.channels.get('test-operation-sequence', { attachOnSubscribe: false });
    return { client, channel, sent };
  }

  /**
   * @nospec
   */
  it('realtime mutation methods send operation.sequence as version.sequence', async function () {
    const { client, channel, sent } = await realtimeChannel();

    await channel.updateMessage({ serial: 's1', data: 'a' }, { sequence: 1, description: 'edit' });
    await channel.appendMessage({ serial: 's1', data: 'b' }, { sequence: 2 });
    await channel.patchMessage({ serial: 's1', patches: PATCHES }, { sequence: 3 });
    await channel.deleteMessage({ serial: 's1' }, { sequence: 4 });

    expect(sent.map((pm) => pm.messages[0].version)).to.deep.equal([
      { sequence: 1, description: 'edit' },
      { sequence: 2 },
      { sequence: 3 },
      { sequence: 4 },
    ]);
    client.close();
  });

  /**
   * @nospec
   */
  it('HTTP mutation methods send operation.sequence as version.sequence', async function () {
    const bodies: any[] = [];
    const mock = new MockHttpClient({
      onConnectionAttempt: (conn) => conn.respond_with_success(),
      onRequest: (req) => {
        bodies.push(JSON.parse(req.body));
        req.respond_with(200, { versionSerial: 'vs1' });
      },
    });
    installMockHttp(mock);

    const client = new Ably.Http({ key: 'appId.keyId:keySecret', useBinaryProtocol: false });
    const channel = client.channels.get('test-operation-sequence');
    const message = (fields: any) => Ably.Http.Message.fromValues(fields);

    await channel.updateMessage(message({ serial: 's1', data: 'a' }), { sequence: 1, description: 'edit' });
    await channel.appendMessage(message({ serial: 's1', data: 'b' }), { sequence: 2 });
    await channel.patchMessage(message({ serial: 's1', patches: PATCHES }), { sequence: 3 });
    await channel.deleteMessage(message({ serial: 's1' }), { sequence: 4 });

    expect(bodies.map((body) => body.version)).to.deep.equal([
      { sequence: 1, description: 'edit' },
      { sequence: 2 },
      { sequence: 3 },
      { sequence: 4 },
    ]);
  });
});
