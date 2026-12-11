// Workflows for uts/temporal/integration/temporal_http_test.md and relay_test.md.

import { sleep } from '@temporalio/workflow';
import { WorkflowStream } from '@temporalio/workflow-streams/workflow';
import { startAblyRelay, TemporalAblyHttpClient } from '../../../../src/platform/temporal/src/workflow.js';
import { captureError, describeValue } from './common';

export async function integrationPublishWithIds(channelName: string): Promise<void> {
  await new TemporalAblyHttpClient().channels.get(channelName).publish([
    { name: 'a', data: 'one' },
    { name: 'b', data: { n: 2 } },
  ]);
}

export async function integrationPublishOnce(channelName: string): Promise<void> {
  await new TemporalAblyHttpClient().channels.get(channelName).publish('e', 'data');
}

export async function integrationBinaryRoundTrip(channelName: string) {
  const channel = new TemporalAblyHttpClient().channels.get(channelName);
  await channel.publish('bin', new Uint8Array([0, 1, 2, 250, 255]));
  for (let attempt = 0; attempt < 20; attempt++) {
    const page = await channel.history();
    if (page.items.length === 1) {
      return describeValue(page.items[0].data);
    }
    await sleep(500);
  }
  return null;
}

export async function integrationCapabilityError(channelName: string) {
  return captureError(() => new TemporalAblyHttpClient().channels.get(channelName).publish('e', 'x'));
}

export async function integrationRelaySource(channelName: string) {
  const stream = new WorkflowStream();
  const relay = await startAblyRelay(stream, {
    routes: [{ topics: ['agent'], adapter: 'events', channel: channelName }],
  });
  for (let n = 0; n < 3; n++) {
    stream.topic('agent').publish({ n });
  }
  stream.topic('other').publish('not routed');
  return relay.complete();
}
