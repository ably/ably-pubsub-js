import * as http from 'http';
import type { AddressInfo } from 'net';
import { expect } from 'chai';
import { CancelledFailure } from '@temporalio/common';
import { Worker, type WorkerOptions } from '@temporalio/worker';
import { createHttpClient } from '@ably/pubsub-server';
import * as WorkerEntryPoint from '../../../src/platform/temporal/src/index';
import { AblyHttpPlugin } from '../../../src/platform/temporal/src/worker/plugin';
import { ActivityNames } from '../../../src/platform/temporal/src/common/activities';
import { createActivities } from '../../../src/platform/temporal/src/worker/activities';
import { activityEnvironment, runActivity, toWire } from './worker-helpers';
import { version as serverVersion } from '../../../../server/package.json';

const KEY = 'appId.keyId:keySecret';

function configuredActivities(plugin: AblyHttpPlugin, activities: object = {}): Record<string, any> {
  const options = plugin.configureWorker({ taskQueue: 'test', activities } as WorkerOptions);
  return options.activities as Record<string, any>;
}

interface ReceivedRequest {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

describe('temporal/worker/plugin', function () {
  // The plugin creates its client with the built `@ably/pubsub-server`, which the UTS mock HTTP client does not
  // reach, so these tests serve the Ably REST API from a local HTTP server.
  let server: http.Server;
  let port: number;
  const received: ReceivedRequest[] = [];
  /** Whether the server leaves each request without a response. */
  let hang = false;
  /** Called once the server has received a request, before it responds. */
  let onRequest: (() => void) | undefined;

  before(async function () {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, headers: req.headers, body });
        onRequest?.();
        if (hang) {
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ serials: ['s0'] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(async function () {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(function () {
    received.length = 0;
    hang = false;
    onRequest = undefined;
  });

  function plugin(clientOptions: object = {}): AblyHttpPlugin {
    return new AblyHttpPlugin({
      clientOptions: { key: KEY, endpoint: 'localhost', port, tls: false, useBinaryProtocol: false, ...clientOptions },
    });
  }

  it('is named AblyHttpPlugin', function () {
    expect(plugin().name).to.equal('AblyHttpPlugin');
  });

  it('has the version of @ably/pubsub-server, for the worker to report', function () {
    expect(serverVersion).to.match(/^\d+\.\d+\.\d+/);
    expect(plugin().version).to.equal(serverVersion);
  });

  it('registers every Ably activity alongside the application activities', function () {
    const myActivity = async () => 'mine';

    const activities = configuredActivities(plugin(), { myActivity });

    expect(Object.keys(activities).sort()).to.deep.equal([...Object.values(ActivityNames), 'myActivity'].sort());
    expect(activities.myActivity).to.equal(myActivity);
    for (const name of Object.values(ActivityNames)) {
      expect(name.startsWith('ably.'), name).to.equal(true);
      expect(activities[name], name).to.be.a('function');
    }
  });

  describe('activity names already registered', function () {
    const anotherPlugin = /already has another AblyHttpPlugin/;

    it('rejects an application activity with the name of an Ably activity', function () {
      const myPublish = async () => 'mine';

      expect(() => configuredActivities(plugin(), { [ActivityNames.publish]: myPublish })).to.throw(
        TypeError,
        `The worker's activities already include an activity named '${ActivityNames.publish}', which AblyHttpPlugin would replace with its own.`,
      );
    });

    it('names every application activity that it would replace', function () {
      const activities = { [ActivityNames.publish]: async () => 1, [ActivityNames.time]: async () => 2 };

      expect(() => configuredActivities(plugin(), activities)).to.throw(
        TypeError,
        `already include activities named '${ActivityNames.publish}', '${ActivityNames.time}',`,
      );
    });

    it('rejects the activities from createActivities as application activities', function () {
      const activities = createActivities(createHttpClient({ key: KEY }));

      expect(() => configuredActivities(plugin(), activities)).to.throw(TypeError, /do not also add AblyHttpPlugin\.$/);
    });

    it('ignores a value under an Ably name that is not a function, as the worker does', function () {
      const activities = configuredActivities(plugin(), { [ActivityNames.publish]: 'not an activity' });

      expect(activities[ActivityNames.publish]).to.be.a('function');
    });

    it('ignores an Ably name inherited by the activities object, as the worker does', function () {
      const inherited = Object.create({ [ActivityNames.publish]: async () => 'inherited' });

      expect(configuredActivities(plugin(), inherited)[ActivityNames.publish]).to.be.a('function');
    });

    it('rejects a second AblyHttpPlugin on the same worker', function () {
      const first = plugin();
      const second = plugin();
      const options = first.configureWorker({ taskQueue: 'test', activities: {} } as WorkerOptions);

      expect(() => second.configureWorker(options)).to.throw(TypeError, anotherPlugin);
    });

    it('accepts the same AblyHttpPlugin added twice', function () {
      const only = plugin();
      const once = only.configureWorker({ taskQueue: 'test', activities: {} } as WorkerOptions);

      const twice = only.configureWorker(once);

      expect(twice.activities).to.deep.equal(once.activities);
    });

    it('makes Worker.create reject a second AblyHttpPlugin, before it connects', async function () {
      let caught: unknown;
      try {
        await Worker.create({ taskQueue: 'test', plugins: [plugin(), plugin()] });
      } catch (err) {
        caught = err;
      }

      expect(caught).to.be.instanceOf(TypeError);
      expect((caught as TypeError).message).to.match(anotherPlugin);
    });
  });

  it('creates its own client from clientOptions', async function () {
    const result = await runActivity(
      activityEnvironment(),
      configuredActivities(plugin())[ActivityNames.publish],
      toWire({ channel: 'chat', messages: [{ name: 'e', data: 'AQID', encoding: 'base64' }] }),
    );

    expect(result).to.deep.equal({ serials: ['s0'] });
    expect(received).to.have.length(1);
    expect(received[0].method).to.equal('POST');
    expect(received[0].url).to.match(/^\/channels\/chat\/messages(\?|$)/);
    expect(received[0].headers.authorization).to.equal(`Basic ${Buffer.from(KEY).toString('base64')}`);
    const [message] = JSON.parse(received[0].body);
    expect(message).to.include({ name: 'e', data: 'AQID', encoding: 'base64' });
    expect(message).to.not.have.property('extras');
  });

  it('abandons its request when the activity is cancelled, and fails as cancelled', async function () {
    hang = true;
    const env = activityEnvironment();
    // Cancel once the server holds the request, so that the cancellation always finds it in flight.
    let cancelledAt = 0;
    onRequest = () => {
      cancelledAt = Date.now();
      env.cancel();
    };

    let caught: unknown;
    try {
      await runActivity(
        env,
        configuredActivities(plugin({ fallbackHosts: ['127.0.0.1'], logLevel: 0 }))[ActivityNames.history],
        toWire({ channel: 'chat' }),
      );
    } catch (err) {
      caught = err;
    }

    // The request is abandoned at the cancellation, well before its 10 second httpRequestTimeout.
    expect(cancelledAt).to.be.above(0);
    expect(Date.now() - cancelledAt).to.be.below(1000);
    expect(caught).to.be.instanceOf(CancelledFailure);
    expect(received).to.have.length(1);
    expect(received[0].headers.host).to.equal(`localhost:${port}`);
  });

  it('does not expose its client', function () {
    expect(plugin()).to.not.have.property('client');
  });

  it('rejects options without a ClientOptions object', function () {
    const message = /do not include the Ably ClientOptions object in `clientOptions`/;
    expect(() => new (AblyHttpPlugin as any)()).to.throw(TypeError, message);
    expect(() => new AblyHttpPlugin({} as any)).to.throw(TypeError, message);
    expect(() => new AblyHttpPlugin({ client: { key: KEY } } as any)).to.throw(TypeError, message);
    expect(() => new AblyHttpPlugin({ clientOptions: KEY } as any)).to.throw(TypeError, message);
    expect(() => new AblyHttpPlugin({ clientOptions: null } as any)).to.throw(TypeError, message);
    expect(() => new AblyHttpPlugin({ clientOptions: [KEY] } as any)).to.throw(TypeError, message);
  });

  it('exports the worker API from the entry point', function () {
    expect(Object.keys(WorkerEntryPoint).sort()).to.deep.equal(
      [
        'ABLY_ERROR_TYPE',
        'AblyHttpPlugin',
        'AblyRelayPlugin',
        'ActivityNames',
        'createActivities',
        'getAblyErrorDetails',
        'publishPerEvent',
        'RELAY_UNSUPPORTED_EVENT_TYPE',
        'unsupportedRelayEvent',
      ].sort(),
    );
  });
});
