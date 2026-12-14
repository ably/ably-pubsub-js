// Derived from uts/temporal/integration/temporal_http_test.md in the specification repo. Needs network access to the
// Ably sandbox, and the built packages (`npm run build:packages`), since the plugin creates its client with them.

import { randomUUID } from 'crypto';
import { expect } from 'chai';
import * as Ably from '@ably/pubsub-server';
import { AblyHttpPlugin } from '../../../../src/platform/temporal/src/worker/plugin';
import { createActivities } from '../../../../src/platform/temporal/src/worker/activities';
import {
  getSandboxApp,
  SANDBOX_ENDPOINT,
  setupSandbox,
  teardownSandbox,
} from '../../../uts/realtime/integration/sandbox';
import { runActivity } from '../activity-harness';
import { splitId, UUID_PATTERN, WorkflowTestEnv } from '../workflow-harness';

function keyWithCapability(capability: Record<string, string[]>): string {
  const key = getSandboxApp().keys.find(
    (candidate) => JSON.stringify(JSON.parse(candidate.capability)) === JSON.stringify(capability),
  );
  if (!key) {
    throw new Error(`The sandbox app has no key with the capability ${JSON.stringify(capability)}`);
  }
  return key.keyStr;
}

function envWith(key: string): WorkflowTestEnv {
  return new WorkflowTestEnv({
    stubAblyActivities: false,
    plugins: [new AblyHttpPlugin({ clientOptions: { key, endpoint: SANDBOX_ENDPOINT } })],
  });
}

async function historyOf(rest: Ably.PubSubHttpClient, channel: string, count: number) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const page = await rest.channels.get(channel).history({ direction: 'forwards' });
    if (page.items.length >= count || Date.now() > deadline) {
      return page;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe('uts/temporal/integration/temporal_http', function () {
  this.timeout(180_000);
  let env: WorkflowTestEnv;
  let rest: Ably.PubSubHttpClient;

  before(async function () {
    await setupSandbox();
    const key = keyWithCapability({ '*': ['*'] });
    rest = Ably.createHttpClient({ key, endpoint: SANDBOX_ENDPOINT });
    env = envWith(key);
    await env.start();
  });

  after(async function () {
    await env?.stop();
    await teardownSandbox();
  });

  // UTS: temporal/integration/TMPI1/publish-with-ids-0
  it('TMPI1 - publish from a workflow with generated IDs', async function () {
    const channel = `temporal-TMPI1-${randomUUID()}`;
    const run = await env.runWorkflow('integrationPublishWithIds', [channel]);
    const history = await historyOf(rest, channel, 2);

    expect(run.failure).to.equal(null);
    const [first, second] = history.items.map((message) => splitId(message.id!));
    expect(first.base).to.match(UUID_PATTERN);
    expect(second.base).to.equal(first.base);
    expect([first.index, second.index]).to.deep.equal([0, 1]);
    expect(history.items[0].name).to.equal('a');
    expect(history.items[0].data).to.equal('one');
    expect(history.items[1].data).to.deep.equal({ n: 2 });
  });

  // UTS: temporal/integration/TMPI2/dedup-on-retry-0
  it('TMPI2 - a repeated publish activity is deduplicated', async function () {
    const channel = `temporal-TMPI2-${randomUUID()}`;
    const run = await env.runWorkflow('integrationPublishOnce', [channel]);
    const publishInput = run.scheduled.find((activity) => activity.name === 'ably.channel.publish')!.input;

    await runActivity(createActivities(rest)['ably.channel.publish'], publishInput, { attempt: 2 });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const history = await rest.channels.get(channel).history();

    expect(history.items).to.have.length(1);
  });

  // UTS: temporal/integration/TMPB5/binary-round-trip-0
  it('TMPB5 - binary data round trip', async function () {
    const channel = `temporal-TMPB5-${randomUUID()}`;
    const run = await env.runWorkflow('integrationBinaryRoundTrip', [channel]);
    const restHistory = await historyOf(rest, channel, 1);

    expect(run.result).to.deep.equal({ $bytes: [0, 1, 2, 250, 255] });
    expect([...(restHistory.items[0].data as Uint8Array)]).to.deep.equal([0, 1, 2, 250, 255]);
  });

  // UTS: temporal/integration/TMPW4b/capability-error-0
  it('TMPW4b - a capability error is not retried', async function () {
    const restricted = envWith(keyWithCapability({ '*': ['subscribe'] }));
    await restricted.start();
    try {
      const run = await restricted.runWorkflow('integrationCapabilityError', [`temporal-TMPW4b-${randomUUID()}`]);

      expect(run.result.isActivityFailure).to.equal(true);
      expect(run.result.details.code).to.equal(40160);
      expect(run.result.details.statusCode).to.equal(401);
      expect(run.result.nonRetryable).to.equal(true);
      expect(run.scheduled.find((activity) => activity.name === 'ably.channel.publish')!.attempts).to.equal(1);
    } finally {
      await restricted.stop();
    }
  });
});
