// Workflows for uts/temporal/unit/workflow_client.md.

import { TemporalAblyHttpClient } from '../../../../src/platform/temporal/src/workflow.js';
import { captureError, describeValue } from './common';

export async function tmpc2dBothOptions(): Promise<void> {
  const client = new TemporalAblyHttpClient({
    activityOptions: { startToCloseTimeout: '10s' },
    localActivityOptions: { startToCloseTimeout: '10s' },
  });
  await client.time();
}

export async function tmpc3aDefaultOptions(): Promise<number> {
  return new TemporalAblyHttpClient().time();
}

export async function tmpc3aActivityOptions(): Promise<void> {
  const client = new TemporalAblyHttpClient({
    activityOptions: { startToCloseTimeout: '10 seconds', retry: { maximumAttempts: 3 } },
  });
  await client.time();
}

export async function tmpc3bLocalActivities(): Promise<void> {
  const client = new TemporalAblyHttpClient({ localActivityOptions: { retry: { maximumAttempts: 2 } } });
  await client.channels.get('chat').publish('status', 'thinking');
}

export async function tmpc4Summaries(): Promise<void> {
  const client = new TemporalAblyHttpClient();
  const channel = client.channels.get('chat:123');
  await channel.publish('e', 'd');
  await channel.presence.get();
  const page = await channel.history();
  await page.next();
  await client.time();
  await client.request('post', '/keys', 3, { secret: 's' }, { a: 1 });
  await client.batchPublish([
    { channels: ['a', 'b'], messages: [{ name: 'x' }] },
    { channels: ['b'], messages: [{ name: 'y' }] },
  ]);
  await client.batchPresence(['a']);
  await client.push.admin.deviceRegistrations.save({ id: 'device-1' } as never);
}

export async function tmpc3cSummaryOverride(): Promise<void> {
  const client = new TemporalAblyHttpClient({ activityOptions: { summary: 'mine' } as never });
  await client.channels.get('chat').status();
}

export async function tmpc3dActivityFailure() {
  const client = new TemporalAblyHttpClient();
  return captureError(() => client.channels.get('chat').publish('e', 'd'));
}

export async function tmpc5Time(): Promise<number> {
  return new TemporalAblyHttpClient().time();
}

export async function tmpc6aInvalidMethodPath() {
  const client = new TemporalAblyHttpClient();
  return [
    await captureError(() => client.request(42 as never, '/time', 3)),
    await captureError(() => client.request('get', null as never, 3)),
  ];
}

export async function tmpc6bRequest() {
  const response = await new TemporalAblyHttpClient().request(
    'post',
    '/things',
    3,
    { q: '1' },
    { a: 1 },
    { 'X-Custom': 'y' },
  );
  return {
    items: response.items,
    statusCode: response.statusCode,
    success: response.success,
    errorCode: response.errorCode ?? null,
    errorMessage: response.errorMessage ?? null,
    headers: response.headers,
  };
}

export async function tmpc7BatchPublish() {
  const client = new TemporalAblyHttpClient({ idempotentPublishing: false });
  const single = await client.batchPublish({ channels: ['a'], messages: [{ name: 'x' }] });
  const many = await client.batchPublish([{ channels: ['a'], messages: [{ name: 'x' }] }]);
  return [single, many];
}

export async function tmpc8aInvalidChannels() {
  const client = new TemporalAblyHttpClient();
  return [
    await captureError(() => client.batchPresence('a,b' as never)),
    await captureError(() => client.batchPresence(['a', 1] as never)),
  ];
}

export async function tmpc8bBatchPresence() {
  const batches = await new TemporalAblyHttpClient().batchPresence(['a']);
  const [message] = (batches[0] as { results: { presence: { data: unknown; encoding?: unknown }[] }[] }).results[0]
    .presence;
  return describeValue({ data: message.data, encoding: message.encoding ?? null });
}
