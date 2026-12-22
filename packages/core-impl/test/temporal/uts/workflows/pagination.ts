// Workflows for uts/temporal/unit/workflow_pagination.md.

import { TemporalAblyHttpClient } from '../../../../src/platform/temporal/src/workflow.js';
import { captureError } from './common';

export async function tmpg2NextPage() {
  const first = await new TemporalAblyHttpClient().channels.get('chat').history({ limit: 1 });
  const before = { items: first.items, hasNext: first.hasNext(), isLast: first.isLast() };
  const second = (await first.next())!;
  const after = { items: second.items, hasNext: second.hasNext(), isLast: second.isLast() };
  const third = await second.next();
  return { before, after, third: third ?? null };
}

export async function tmpg2cRelatedPageInput(): Promise<void> {
  const page = await new TemporalAblyHttpClient().channels.get('chat').getMessageVersions('serial-1');
  await page.next();
  const devices = await new TemporalAblyHttpClient().push.admin.deviceRegistrations.list({ clientId: 'c' } as never);
  await devices.next();
}

export async function tmpg2dFirstCurrent() {
  const { presence } = new TemporalAblyHttpClient().channels.get('chat');
  const page = await presence.get();
  await page.first();
  await page.current();
  const bare = await new TemporalAblyHttpClient().channels.get('nolinks').presence.get();
  return [await captureError(() => bare.first()), await captureError(() => bare.current())];
}

export async function tmpg4RequestNextPage() {
  const first = await new TemporalAblyHttpClient().request(
    'post',
    '/things',
    3,
    { q: '1' },
    { a: 1 },
    { 'X-Custom': 'y' },
  );
  const second = (await first.next())!;
  return {
    statusCode: second.statusCode,
    items: second.items,
    errorCode: second.errorCode ?? null,
    errorMessage: second.errorMessage ?? null,
    headers: second.headers,
  };
}
