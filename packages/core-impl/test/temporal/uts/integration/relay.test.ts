// Derived from uts/temporal/integration/relay_test.md in the specification repo. Needs network access to the Ably
// sandbox, and the built packages (`npm run build:packages`).

import { randomUUID } from 'crypto';
import { expect } from 'chai';
import * as Ably from '@ably/pubsub-server';
import { AblyRelayPlugin } from '../../../../src/platform/temporal/src/worker/relay/plugin';
import { publishPerEvent } from '../../../../src/platform/temporal/src/worker/relay/adapter';
import {
  getSandboxApp,
  SANDBOX_ENDPOINT,
  setupSandbox,
  teardownSandbox,
} from '../../../uts/realtime/integration/sandbox';
import { WorkflowTestEnv } from '../workflow-harness';

describe('uts/temporal/integration/relay', function () {
  this.timeout(180_000);
  let env: WorkflowTestEnv;
  let pool: Ably.RealtimeChannelPool;
  let rest: Ably.PubSubHttpClient;

  before(async function () {
    await setupSandbox();
    const key = getSandboxApp().keys[0].keyStr;
    pool = Ably.createRealtimeChannelPool({ key, endpoint: SANDBOX_ENDPOINT }, { size: 1 });
    await pool.open();
    rest = Ably.createHttpClient({ key, endpoint: SANDBOX_ENDPOINT });
    env = new WorkflowTestEnv({
      stubAblyActivities: false,
      plugins: [new AblyRelayPlugin({ pool, adapters: { events: publishPerEvent() } })],
    });
    await env.start();
  });

  after(async function () {
    await env?.stop();
    await pool?.close();
    await teardownSandbox();
  });

  // UTS: temporal/integration/TMPR8f/relay-end-to-end-0
  it('TMPR8f - relay a stream to a channel end to end', async function () {
    const channel = `temporal-relay-${randomUUID()}`;
    const run = await env.runWorkflow('integrationRelaySource', [channel]);
    let history = await rest.channels.get(channel).history({ direction: 'forwards' });
    for (let attempt = 0; attempt < 40 && history.items.length < 3; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      history = await rest.channels.get(channel).history({ direction: 'forwards' });
    }

    expect(run.result.status).to.equal('succeeded');
    expect(run.result.routes).to.deep.equal([{ channel, topics: ['agent'], status: 'completed', skipped: 0 }]);
    expect(history.items.map((message) => message.name)).to.deep.equal(['agent', 'agent', 'agent']);
    expect(history.items.map((message) => message.data)).to.deep.equal([{ n: 0 }, { n: 1 }, { n: 2 }]);
  });
});
