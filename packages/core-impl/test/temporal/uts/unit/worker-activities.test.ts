// Derived from uts/temporal/unit/worker_activities.md in the specification repo.

import { expect } from 'chai';
import msgpack from '@ably/msgpack-js';
import { restoreAll } from '../../../uts/helpers';
import type { PendingRequest } from '../../../uts/mock_http';
import { createActivities } from '../../../../src/platform/temporal/src/worker/activities';
import { jsonBody, mockAbly, queryParams } from '../../unit/worker-helpers';
import { failureOf, pollUntil, runActivity, startActivity } from '../activity-harness';

const LINK =
  '<./messages?limit=2&direction=backwards>; rel="first", ' +
  '<./messages?limit=2&direction=backwards>; rel="current", ' +
  '<./messages?limit=2&direction=backwards&cursor=abc%3A1>; rel="next"';

function asArray(body: unknown): any[] {
  return Array.isArray(body) ? body : [body];
}

/** Responds with a MessagePack body, as a binary-protocol response. */
function respondWithMsgpack(req: PendingRequest, status: number, body: unknown): void {
  req._resolve!({ error: null, body: msgpack.encode(body) as any, headers: {}, unpacked: false, statusCode: status });
}

describe('uts/temporal/unit/worker_activities', function () {
  afterEach(function () {
    restoreAll();
  });

  // UTS: temporal/unit/TMPW2a/publish-unchanged-0
  it('TMPW2a - publish performs the REST publish with the messages unchanged', async function () {
    const { client, requests } = mockAbly((req) => req.respond_with(201, { serials: ['s0', 's1'] }));
    const activities = createActivities(client);

    const { result } = await runActivity(activities['ably.channel.publish'], {
      channel: 'chat:1',
      messages: [
        { id: 'base:0', name: 'status', data: { status: 'thinking' } },
        { id: 'base:1', name: 'bin', data: 'AQID', encoding: 'base64' },
      ],
      options: { quickAck: 'true' },
    });

    expect(result).to.deep.equal({ serials: ['s0', 's1'] });
    expect(requests).to.have.length(1);
    expect(requests[0].method.toUpperCase()).to.equal('POST');
    expect(requests[0].url.pathname).to.equal(`/channels/${encodeURIComponent('chat:1')}/messages`);
    expect(queryParams(requests[0]).quickAck).to.equal('true');
    const body = asArray(jsonBody(requests[0]));
    expect(body.map((m) => m.id)).to.deep.equal(['base:0', 'base:1']);
    expect(body[1].data).to.equal('AQID');
    expect(body[1].encoding).to.equal('base64');
  });

  // UTS: temporal/unit/TMPW2a/update-message-1
  it('TMPW2a - update sends the message, operation and params', async function () {
    const { client, requests } = mockAbly((req) => req.respond_with(200, { versionSerial: 'v1' }));
    const activities = createActivities(client);

    const { result } = await runActivity(activities['ably.channel.updateMessage'], {
      channel: 'chat',
      message: { serial: 'serial-1', data: 'edited' },
      operation: { description: 'edit' },
      options: { idempotencyKey: 'key-1' },
    });

    expect(result).to.deep.equal({ versionSerial: 'v1' });
    expect(requests[0].method.toUpperCase()).to.equal('PATCH');
    expect(requests[0].url.pathname).to.equal('/channels/chat/messages/serial-1');
    expect(queryParams(requests[0]).idempotencyKey).to.equal('key-1');
    const body = jsonBody(requests[0]);
    expect(body.action).to.equal(1);
    expect(body.data).to.equal('edited');
    expect(body.version).to.deep.equal({ description: 'edit' });
  });

  // UTS: temporal/unit/TMPG1b/wire-page-links-0
  it('TMPG1 - paginated activities return a wire page', async function () {
    const { client } = mockAbly((req) =>
      req.respond_with(200, [{ id: 'm1', name: 'e', data: '{"a":1}', encoding: 'json', timestamp: 1 }], {
        link: LINK,
      }),
    );
    const activities = createActivities(client);

    const { result: page } = await runActivity(activities['ably.channel.history'], {
      channel: 'chat',
      params: { limit: 2, direction: 'backwards' },
    });

    expect(page.items).to.have.length(1);
    expect(page.items[0].id).to.equal('m1');
    expect(page.items[0].data).to.deep.equal({ a: 1 });
    expect(page.items[0].encoding ?? null).to.equal(null);
    expect(page.links).to.deep.equal({
      first: { limit: '2', direction: 'backwards' },
      current: { limit: '2', direction: 'backwards' },
      next: { limit: '2', direction: 'backwards', cursor: 'abc:1' },
    });
  });

  // UTS: temporal/unit/TMPG1b/no-links-1
  it('TMPG1b - absent links are omitted', async function () {
    const { client } = mockAbly((req) => req.respond_with(200, []));
    const activities = createActivities(client);

    const { result: page } = await runActivity(activities['ably.channel.presence.get'], { channel: 'chat' });

    expect(page).to.deep.equal({ items: [], links: {} });
  });

  // UTS: temporal/unit/TMPG1c/link-same-as-next-0
  it("TMPG1c - a link's params request the same page as next()", async function () {
    const { client, requests } = mockAbly((req) => req.respond_with(200, [{ id: 'm1' }], { link: LINK }));
    const activities = createActivities(client);

    const direct = await client.channels.get('chat').history({ limit: 2, direction: 'backwards' });
    await direct.next();
    const viaNext = requests[1];

    const { result: page } = await runActivity(activities['ably.channel.history'], {
      channel: 'chat',
      params: { limit: 2, direction: 'backwards' },
    });
    await runActivity(activities['ably.channel.history'], { channel: 'chat', params: page.links.next });
    const viaActivity = requests[3];

    expect(viaActivity.method.toUpperCase()).to.equal(viaNext.method.toUpperCase());
    expect(viaActivity.url.pathname).to.equal(viaNext.url.pathname);
    expect(queryParams(viaActivity)).to.deep.equal(queryParams(viaNext));
  });

  // UTS: temporal/unit/TMPB4a/result-data-base64-0
  it('TMPB4a - binary message data in results is returned as base64', async function () {
    const { client } = mockAbly((req) =>
      req.respond_with(200, [
        { id: 'm1', data: 'CQgH', encoding: 'base64' },
        { id: 'm2', data: 'plain' },
      ]),
    );
    const activities = createActivities(client);

    const { result: page } = await runActivity(activities['ably.channel.history'], { channel: 'chat' });

    expect(page.items[0].data).to.equal('CQgH');
    expect(page.items[0].encoding).to.equal('base64');
    expect(page.items[1].data).to.equal('plain');
    expect(page.items[1].encoding ?? null).to.equal(null);
  });

  // UTS: temporal/unit/TMPB4b/other-binary-base64-0
  it('TMPB4b - other binary values in results are returned as base64 strings', async function () {
    const { client } = mockAbly((req) => respondWithMsgpack(req, 200, { blob: Buffer.from([7, 8]) }), {
      useBinaryProtocol: true,
      liveObjects: true,
    });
    const activities = createActivities(client);

    const { result } = await runActivity(activities['ably.channel.object.get'], { channel: 'chat' });

    expect(result).to.deep.equal({ blob: 'Bwg=' });
  });

  // UTS: temporal/unit/TMPW2c/object-bytes-decoded-0
  it('TMPW2c - object.publish decodes bytes before sending', async function () {
    const { client, requests } = mockAbly(
      (req) => respondWithMsgpack(req, 200, { messageId: 'm1', channel: 'chat', objectIds: [] }),
      { useBinaryProtocol: true, liveObjects: true },
    );
    const activities = createActivities(client);

    await runActivity(activities['ably.channel.object.publish'], {
      channel: 'chat',
      operations: [{ id: 'b:0', objectId: 'map:1', mapSet: { key: 'k', value: { bytes: 'Bwg=' } } }],
    });

    const body = asArray(msgpack.decode(requests[0].body));
    expect(Buffer.isBuffer(body[0].mapSet.value.bytes)).to.equal(true);
    expect([...body[0].mapSet.value.bytes]).to.deep.equal([7, 8]);
    expect(body[0].id).to.equal('b:0');
  });

  // UTS: temporal/unit/TMPG3/request-error-response-0
  it('TMPG3 - request returns the response, including an error response', async function () {
    const { client, requests } = mockAbly((req) =>
      req.respond_with(
        404,
        { error: { code: 40400, statusCode: 404, message: 'Not found' } },
        { 'x-ably-errorcode': '40400', 'x-ably-errormessage': 'Not found' },
      ),
    );
    const activities = createActivities(client);

    const { result } = await runActivity(activities['ably.request'], {
      method: 'get',
      path: '/missing',
      version: 3,
      params: { a: '1' },
    });

    expect(requests[0].method.toUpperCase()).to.equal('GET');
    expect(requests[0].url.pathname).to.equal('/missing');
    expect(queryParams(requests[0]).a).to.equal('1');
    expect(result.statusCode).to.equal(404);
    expect(result.success).to.equal(false);
    expect(result.errorCode).to.equal(40400);
    expect(result.errorMessage).to.equal('Not found');
    expect(result.links).to.deep.equal({});
    expect(result.headers).to.be.an('object');
  });

  // UTS: temporal/unit/TMPW2b/push-list-empty-params-0
  it('TMPW2b - push list activities pass empty params when there are none', async function () {
    const { client, requests } = mockAbly((req) => req.respond_with(200, []));
    const activities = createActivities(client);

    const { result: page } = await runActivity(activities['ably.push.admin.channelSubscriptions.listChannels'], {});

    expect(page).to.deep.equal({ items: [], links: {} });
    expect(requests[0].method.toUpperCase()).to.equal('GET');
    expect(requests[0].url.pathname).to.equal('/push/channels');
  });

  // UTS: temporal/unit/TMPW2a/push-admin-2
  it('TMPW2a - push admin activities', async function () {
    const { client, requests } = mockAbly((req) => req.respond_with(200, { id: 'd1', platform: 'ios' }));
    const activities = createActivities(client);

    await runActivity(activities['ably.push.admin.publish'], {
      recipient: { clientId: 'c1' },
      payload: { notification: { title: 'Hi' } },
    });
    const { result: got } = await runActivity(activities['ably.push.admin.deviceRegistrations.get'], {
      argument: 'd1',
    });
    await runActivity(activities['ably.push.admin.channelSubscriptions.removeWhere'], {
      argument: { channel: 'news' },
    });

    expect(requests[0].method.toUpperCase()).to.equal('POST');
    expect(requests[0].url.pathname).to.equal('/push/publish');
    expect(jsonBody(requests[0]).recipient).to.deep.equal({ clientId: 'c1' });
    expect(requests[1].method.toUpperCase()).to.equal('GET');
    expect(requests[1].url.pathname).to.equal('/push/deviceRegistrations/d1');
    expect(got.id).to.equal('d1');
    expect(requests[2].method.toUpperCase()).to.equal('DELETE');
    expect(requests[2].url.pathname).to.equal('/push/channelSubscriptions');
    expect(queryParams(requests[2]).channel).to.equal('news');
  });

  // UTS: temporal/unit/TMPW3/channel-released-0
  it('TMPW3 - channels are released once no activity uses them', async function () {
    // ably-js has no Channels#exists (RSN2), so the test reads the client's channel map, as the UTS note allows.
    const exists = (name: string) => name in (client.channels as unknown as { all: object }).all;
    const held: PendingRequest[] = [];
    const { client } = mockAbly((req) =>
      req.url.pathname === '/channels/chat'
        ? held.push(req)
        : req.respond_with(500, { error: { code: 50000, statusCode: 500, message: 'x' } }),
    );
    const activities = createActivities(client);

    const first = startActivity(activities['ably.channel.status'], { channel: 'chat' });
    const second = startActivity(activities['ably.channel.status'], { channel: 'chat' });
    await pollUntil(() => held.length === 2);
    held[0].respond_with(200, { channelId: 'chat' });
    await first.result;
    const whileSecondRunning = exists('chat');
    held[1].respond_with(200, { channelId: 'chat' });
    await second.result;
    const afterBoth = exists('chat');
    await failureOf(runActivity(activities['ably.channel.history'], { channel: 'other' }));
    const afterFailure = exists('other');

    expect(whileSecondRunning).to.equal(true);
    expect(afterBoth).to.equal(false);
    expect(afterFailure).to.equal(false);
  });

  // UTS: temporal/unit/TMPA6/time-0
  it('TMPA6 - time', async function () {
    const { client, requests } = mockAbly((req) => req.respond_with(200, [1700000000000]));
    const activities = createActivities(client);

    const { result } = await runActivity(activities['ably.time'], null);

    expect(result).to.equal(1700000000000);
    expect(requests[0].url.pathname).to.equal('/time');
  });
});
