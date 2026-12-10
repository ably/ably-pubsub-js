// Workflows for uts/temporal/unit/workflow_channel.md.

import { TemporalAblyHttpClient } from '../../../../src/platform/temporal/src/workflow.js';
import { captureError } from './common';

export async function tmpn1aChannelsGet() {
  const client = new TemporalAblyHttpClient();
  const a = client.channels.get('chat');
  const b = client.channels.get('chat');
  const c = client.channels.get('other');
  return {
    same: a === b,
    different: a !== c,
    name: a.name,
    hasPresence: a.presence != null,
    hasAnnotations: a.annotations != null,
    hasObject: a.object != null,
  };
}

export async function tmpn1cChannelOptions() {
  const client = new TemporalAblyHttpClient();
  return captureError(() =>
    (client.channels.get as (...args: unknown[]) => unknown)('secret', { cipher: { key: 'k' } }),
  );
}

export async function tmpn3PublishOverloads() {
  const channel = new TemporalAblyHttpClient({ idempotentPublishing: false }).channels.get('chat');
  const result = await channel.publish('greeting', 'hello', { quickAck: true } as never);
  await channel.publish(null as never, { a: 1 });
  await channel.publish({ name: 'single', data: 1 }, { param: 'x' } as never);
  await channel.publish([{ name: 'one' }, { name: 'two' }]);
  return result;
}

export async function tmpn3dInvalidFirstArgument() {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  const publish = channel.publish.bind(channel) as (...args: unknown[]) => Promise<unknown>;
  return [await captureError(() => publish(42)), await captureError(() => publish(true, 'x'))];
}

export async function tmpn4SerialArguments() {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  const got = await channel.getMessage('serial-1');
  await channel.getMessage({ serial: 'serial-2', name: 'big', data: 'lots of data' });
  await channel.getMessage({ name: 'no-serial' });
  await channel.getMessageVersions({ serial: 'serial-3' }, { limit: 5 } as never);
  await channel.annotations.get({ serial: 'serial-4', data: 'x' }, null as never);
  return got;
}

export async function tmpn4dInvalidSerialArgument() {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  return [
    await captureError(() => channel.getMessage(null as never)),
    await captureError(() => channel.getMessageVersions(42 as never)),
    await captureError(() => channel.annotations.publish(null as never, { type: 'reaction:distinct.v1' })),
  ];
}

export async function tmpn5HistoryStatus() {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  const page = await channel.history({ limit: 10, direction: 'forwards' });
  const status = await channel.status();
  return { items: page.items, status };
}

export async function tmpn6MessageOperations() {
  const channel = new TemporalAblyHttpClient({ idempotentPublishing: false }).channels.get('chat');
  const message = { serial: 's1', data: 'new' };
  const operation = { description: 'edit' };
  const result = await channel.updateMessage(message, operation, { p: '1' } as never);
  await channel.deleteMessage(message, operation);
  await channel.appendMessage(message, operation, { p: '2' } as never);
  await channel.patchMessage({ serial: 's1', patches: { data: [{ op: 'append', path: '/t', value: 'x' }] } } as never);
  return result;
}

export async function tmpn6aInvalidMessage() {
  const channel = new TemporalAblyHttpClient().channels.get('chat');
  return [
    await captureError(() => channel.updateMessage(null as never)),
    await captureError(() => channel.deleteMessage('s1' as never)),
    await captureError(() => channel.appendMessage([{ serial: 's1' }] as never)),
    await captureError(() => channel.patchMessage(42 as never)),
  ];
}

export async function tmpn7Presence() {
  const { presence } = new TemporalAblyHttpClient().channels.get('chat');
  const members = await presence.get({ clientId: 'c1' });
  await presence.history();
  return members.items;
}

export async function tmpn8Annotations() {
  const { annotations } = new TemporalAblyHttpClient({ idempotentPublishing: false }).channels.get('chat');
  const result = await annotations.publish('s1', { type: 'reaction:distinct.v1', name: '👍' });
  await annotations.delete({ serial: 's1' }, { type: 'reaction:distinct.v1', name: '👍' });
  await annotations.get('s1', { limit: 2 } as never);
  return (result as unknown) ?? null;
}

export async function tmpn8aInvalidAnnotation() {
  const { annotations } = new TemporalAblyHttpClient().channels.get('chat');
  return [
    await captureError(() => annotations.publish('s1', null as never)),
    await captureError(() => annotations.delete('s1', ['x'] as never)),
  ];
}
