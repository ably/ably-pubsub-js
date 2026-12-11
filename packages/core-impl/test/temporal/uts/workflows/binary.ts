// Workflows for uts/temporal/unit/workflow_binary.md.

import { TemporalAblyHttpClient } from '../../../../src/platform/temporal/src/workflow.js';
import { captureError, describeValue } from './common';

const bytes = (...values: number[]) => new Uint8Array(values);

export async function tmpb2aMessageData(): Promise<void> {
  const channel = new TemporalAblyHttpClient({ idempotentPublishing: false }).channels.get('chat');
  await channel.publish('bin', bytes(1, 2, 3));
  await channel.publish([
    { name: 'with-encoding', data: bytes(1, 2, 3), encoding: 'utf-8' },
    { name: 'empty-encoding', data: bytes(1, 2, 3), encoding: '' },
    { name: 'text', data: 'plain' },
  ]);
}

export async function tmpb2bOtherArguments(): Promise<void> {
  const client = new TemporalAblyHttpClient({ idempotentPublishing: false });
  const channel = client.channels.get('chat');
  await client.batchPublish({ channels: ['a'], messages: [{ data: bytes(1, 2, 3) }] });
  await channel.appendMessage({ serial: 's1', data: bytes(1, 2, 3) });
  await channel.getMessage({ name: 'no-serial', data: bytes(1, 2, 3) });
  await channel.annotations.publish('s1', { type: 't', data: bytes(1, 2, 3) });
}

export async function tmpb3ObjectBytes(): Promise<void> {
  await new TemporalAblyHttpClient({ idempotentPublishing: false }).channels.get('chat').object.publish([
    { objectId: 'map:1', mapSet: { key: 'k', value: { bytes: bytes(7, 8) } } },
    { objectId: 'map:2', mapSet: { key: 'k', value: { string: 's' } } },
  ] as never);
  await new TemporalAblyHttpClient({ idempotentPublishing: false }).channels.get('chat').object.publish({
    mapCreate: { semantics: 'lww', entries: { a: { data: { bytes: bytes(7, 8) } }, b: { data: { number: 1 } } } },
  } as never);
}

export async function tmpb1bBinaryElsewhere() {
  const client = new TemporalAblyHttpClient({ idempotentPublishing: false });
  return [
    await captureError(() => client.channels.get('chat').publish('e', { image: bytes(1) })),
    await captureError(() => client.request('post', '/x', 3, null, { blob: bytes(1) })),
    await captureError(() => client.push.admin.publish({ clientId: 'c' }, { data: { blob: bytes(1) } })),
  ];
}

function describeMessage(message: { data?: unknown; encoding?: unknown }) {
  return { data: describeValue(message.data), encoding: message.encoding ?? null };
}

export async function tmpb5ResultDecoded() {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  const page = await channel.history();
  const message = await channel.getMessage('s1');
  return { items: page.items.map(describeMessage), message: describeMessage(message) };
}

export async function tmpb6ObjectGet() {
  const { object } = new TemporalAblyHttpClient().channels.get('chat');
  return describeValue({
    full: await object.get({ compact: false } as never),
    compact: await object.get({ compact: true } as never),
  });
}

export async function tmpb7RequestBase64Kept() {
  return (await new TemporalAblyHttpClient().request('get', '/x', 3)).items;
}
