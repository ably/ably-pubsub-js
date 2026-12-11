// Derived from uts/temporal/unit/worker_plugin.md in the specification repo.

import * as http from 'http';
import type { AddressInfo } from 'net';
import { expect } from 'chai';
import type { RealtimeChannelPool } from '@ably/pubsub-server';
import { CancelledFailure } from '@temporalio/common';
import type { WorkerOptions } from '@temporalio/worker';
import { ActivityNames } from '../../../../src/platform/temporal/src/common/activities';
import { AblyHttpPlugin } from '../../../../src/platform/temporal/src/worker/plugin';
import { AblyRelayPlugin } from '../../../../src/platform/temporal/src/worker/relay/plugin';
import { publishPerEvent } from '../../../../src/platform/temporal/src/worker/relay/adapter';
import { failureOf, pollUntil, startActivity } from '../activity-harness';

const KEY = 'appId.keyId:keySecret';

function configuredActivities(plugin: { configureWorker(options: WorkerOptions): WorkerOptions }): Record<string, any> {
  return plugin.configureWorker({ taskQueue: 'test', activities: {} } as WorkerOptions).activities as Record<
    string,
    any
  >;
}

describe('uts/temporal/unit/worker_plugin', function () {
  // UTS: temporal/unit/TMPA2/activity-names-0
  it('TMPA2 - activity names', function () {
    const names = Object.values(ActivityNames);
    expect(names.every((name) => name.startsWith('ably.'))).to.equal(true);
    expect([...names].sort()).to.deep.equal(
      [
        'ably.channel.publish',
        'ably.channel.history',
        'ably.channel.status',
        'ably.channel.getMessage',
        'ably.channel.updateMessage',
        'ably.channel.deleteMessage',
        'ably.channel.appendMessage',
        'ably.channel.patchMessage',
        'ably.channel.getMessageVersions',
        'ably.channel.presence.get',
        'ably.channel.presence.history',
        'ably.channel.annotations.publish',
        'ably.channel.annotations.delete',
        'ably.channel.annotations.get',
        'ably.channel.object.get',
        'ably.channel.object.publish',
        'ably.time',
        'ably.request',
        'ably.batchPublish',
        'ably.batchPresence',
        'ably.push.admin.publish',
        'ably.push.admin.createApnsBroadcast',
        'ably.push.admin.liveActivity.start',
        'ably.push.admin.liveActivity.update',
        'ably.push.admin.liveActivity.end',
        'ably.push.admin.deviceRegistrations.save',
        'ably.push.admin.deviceRegistrations.get',
        'ably.push.admin.deviceRegistrations.list',
        'ably.push.admin.deviceRegistrations.remove',
        'ably.push.admin.deviceRegistrations.removeWhere',
        'ably.push.admin.channelSubscriptions.save',
        'ably.push.admin.channelSubscriptions.list',
        'ably.push.admin.channelSubscriptions.listChannels',
        'ably.push.admin.channelSubscriptions.remove',
        'ably.push.admin.channelSubscriptions.removeWhere',
      ].sort(),
    );
  });

  // UTS: temporal/unit/TMPW1c/registers-activities-0
  it('TMPW1c - the plugin registers every Ably activity', function () {
    const plugin = new AblyHttpPlugin({ clientOptions: { key: KEY } });
    const activities = configuredActivities(plugin);

    expect(Object.keys(activities).sort()).to.deep.equal(Object.values(ActivityNames).sort());
    expect(plugin.name).to.equal('AblyHttpPlugin');
  });

  // UTS: temporal/unit/TMPW1b/invalid-client-options-0
  it('TMPW1b - invalid clientOptions', function () {
    for (const options of [{}, { clientOptions: null }, { clientOptions: 'key' }, { clientOptions: [] }]) {
      expect(() => new AblyHttpPlugin(options as never), JSON.stringify(options)).to.throw(TypeError);
    }
  });

  // UTS: temporal/unit/TMPW1d/abandon-on-cancel-0
  describe('TMPW1d', function () {
    let server: http.Server;
    let port: number;
    const requests: http.IncomingMessage[] = [];
    let open = 0;

    before(async function () {
      // Never responds. A response's close event fires once the client has dropped the connection.
      server = http.createServer((req, res) => {
        requests.push(req);
        open++;
        res.on('close', () => open--);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
    });

    after(async function () {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });

    it("TMPW1d - the plugin's client abandons a request when the activity is cancelled", async function () {
      const plugin = new AblyHttpPlugin({
        clientOptions: {
          key: KEY,
          endpoint: 'localhost',
          port,
          tls: false,
          useBinaryProtocol: false,
          fallbackHosts: ['127.0.0.1'],
          httpRequestTimeout: 60_000,
          logLevel: 0,
        },
      });
      const activities = configuredActivities(plugin);

      const run = startActivity(activities['ably.channel.publish'], { channel: 'chat', messages: [{ name: 'e' }] });
      await pollUntil(() => requests.length === 1);
      run.observations.cancel('CANCELLED');
      const failure = await failureOf(run.result);
      await pollUntil(() => open === 0);

      expect(failure).to.be.instanceOf(CancelledFailure);
      expect(requests).to.have.length(1);
      expect(open).to.equal(0);
    });
  });

  // UTS: temporal/unit/TMPRA1b/invalid-relay-options-0
  it('TMPRA1b - invalid relay plugin options', function () {
    const pool = { get: () => undefined } as unknown as RealtimeChannelPool;
    for (const options of [
      { adapters: { events: publishPerEvent() } },
      { pool: {}, adapters: { events: publishPerEvent() } },
      { pool },
      { pool, adapters: [] },
      { pool, adapters: { events: 'publishPerEvent' } },
    ]) {
      expect(() => new AblyRelayPlugin(options as never)).to.throw(TypeError);
    }

    const plugin = new AblyRelayPlugin({ pool, adapters: { events: publishPerEvent() } });

    expect(Object.keys(configuredActivities(plugin))).to.deep.equal(['ably.relay.route']);
    expect(plugin.name).to.equal('AblyRelayPlugin');
  });
});
