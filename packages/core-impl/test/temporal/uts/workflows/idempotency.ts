// Workflows for uts/temporal/unit/workflow_idempotency.md.

import { TemporalAblyHttpClient } from '../../../../src/platform/temporal/src/workflow.js';
import { captureError, describeValue } from './common';

export async function tmpi2GeneratedIds(): Promise<void> {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  await channel.publish([{ name: 'a' }, { name: 'b' }, { name: 'c' }]);
  await channel.publish('d', 'x');
}

export async function tmpi2CallerIdsKept(): Promise<void> {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  await channel.publish([{ name: 'a', id: 'mine' }, { name: 'b' }]);
  await channel.publish([{ name: 'c', id: '' }]);
}

export async function tmpi1eDisabled(): Promise<void> {
  const channel = new TemporalAblyHttpClient({ idempotentPublishing: false }).channels.get('chat');
  await channel.publish('a', 'x');
  await channel.updateMessage({ serial: 's1' });
  await channel.annotations.publish('s1', { type: 'reaction:distinct.v1' });
  await channel.object.publish({ objectId: 'counter:1', counterInc: { number: 1 } } as never);
}

export async function tmpi1aReplay(): Promise<void> {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  await channel.publish([{ name: 'a' }, { name: 'b' }]);
  await channel.updateMessage({ serial: 's1' });
  await channel.annotations.publish('s1', { type: 'reaction:distinct.v1' });
}

export async function tmpi3BatchPublish(): Promise<void> {
  await new TemporalAblyHttpClient().batchPublish([
    { channels: ['a'], messages: [{ name: 'x' }, { name: 'y' }] },
    { channels: ['b'], messages: { name: 'z' } },
    { channels: ['c'], messages: [{ name: 'w', id: 'mine' }] },
  ] as never);
}

export async function tmpi4IdempotencyKey(): Promise<void> {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  await channel.updateMessage({ serial: 's1' }, undefined, { p: '1' } as never);
  await channel.deleteMessage({ serial: 's1' });
  await channel.updateMessage({ serial: 's1' }, undefined, { idempotencyKey: 'mine' } as never);
}

export async function tmpi5NoKeyForAppend(): Promise<void> {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  await channel.appendMessage({ serial: 's1', data: 'more' });
  await channel.patchMessage({ serial: 's1' } as never, undefined, { p: '1' } as never);
}

export async function tmpi6AnnotationId(): Promise<void> {
  const { annotations } = new TemporalAblyHttpClient().channels.get('chat');
  await annotations.publish('s1', { type: 'reaction:distinct.v1' });
  await annotations.delete('s1', { type: 'reaction:distinct.v1', id: 'mine' } as never);
}

export async function tmpi7cOperationIds(): Promise<void> {
  await new TemporalAblyHttpClient().channels.get('chat').object.publish([
    { objectId: 'counter:1', counterInc: { number: 1 } },
    { path: 'scores.alice', counterInc: { number: 2 } },
  ] as never);
}

export async function tmpi7aNotDeduplicated() {
  const { object } = new TemporalAblyHttpClient().channels.get('chat');
  return [
    await captureError(() => object.publish({ path: 'votes', counterCreate: { count: 0 } } as never)),
    await captureError(() =>
      object.publish([
        { objectId: 'counter:1', counterInc: { number: 1 } },
        { mapCreate: { semantics: 'lww', entries: {} } },
      ] as never),
    ),
    await captureError(() => object.publish({ path: 'scores.*', counterInc: { number: 1 } } as never)),
  ];
}

export async function tmpi7aCallerIdOrDisabled(): Promise<void> {
  const { object } = new TemporalAblyHttpClient().channels.get('chat');
  await object.publish({ path: 'votes', counterCreate: { count: 0 }, id: 'mine' } as never);
  await object.publish({ path: 'votes', counterCreate: { count: 0 } } as never, { idempotentPublishing: false });
  const disabled = new TemporalAblyHttpClient({ idempotentPublishing: false });
  await disabled.channels
    .get('chat')
    .object.publish({ objectId: 'counter:1', counterInc: { number: 1 } } as never, { idempotentPublishing: true });
}

export async function tmpb8CallerObjectsUnmodified() {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  const message = { name: 'a', data: new Uint8Array([1, 2]) };
  const options = { p: '1' };
  const annotation = { type: 'reaction:distinct.v1' };
  const operation = { objectId: 'counter:1', counterInc: { number: 1 } };
  await channel.publish(message);
  await channel.updateMessage({ serial: 's1' }, undefined, options as never);
  await channel.annotations.publish('s1', annotation);
  await channel.object.publish(operation as never);
  return describeValue({ message, options, annotation, operation });
}
