// Workflows for uts/temporal/unit/workflow_object_push.md.

import { TemporalAblyHttpClient } from '../../../../src/platform/temporal/src/workflow.js';
import { captureError } from './common';

export async function tmpo2ObjectGet() {
  const { object } = new TemporalAblyHttpClient().channels.get('chat');
  return [await object.get(), await object.get({ objectId: 'map:1', path: 'a.b' } as never)];
}

export async function tmpo3dSingleOrArray() {
  const { object } = new TemporalAblyHttpClient({ idempotentPublishing: false }).channels.get('chat');
  const result = await object.publish({ objectId: 'counter:1', counterInc: { number: 1 } } as never);
  await object.publish([{ objectId: 'counter:1', counterInc: { number: 1 } }] as never);
  return result;
}

export async function tmpo3bInvalidOperation() {
  const { object } = new TemporalAblyHttpClient().channels.get('chat');
  return [
    await captureError(() => object.publish(null as never)),
    await captureError(() => object.publish([{ objectId: 'counter:1', counterInc: { number: 1 } }, 'x'] as never)),
  ];
}

export async function tmph1PushAdmin() {
  const { admin } = new TemporalAblyHttpClient().push;
  await admin.publish({ clientId: 'c1' }, { notification: { title: 'Hi' } });
  const saved = await admin.deviceRegistrations.save({ id: 'd1', platform: 'ios' } as never);
  await admin.deviceRegistrations.get('d1');
  await admin.deviceRegistrations.get({ id: 'd1', platform: 'ios' } as never);
  await admin.deviceRegistrations.remove({ platform: 'ios' } as never);
  const devices = await admin.deviceRegistrations.list({ clientId: 'c1' } as never);
  await admin.deviceRegistrations.removeWhere({ clientId: 'c1' } as never);
  await admin.channelSubscriptions.save({ channel: 'news', clientId: 'c1' } as never);
  await admin.channelSubscriptions.list({ channel: 'news' } as never);
  await admin.channelSubscriptions.listChannels({} as never);
  await admin.channelSubscriptions.remove({ channel: 'news', clientId: 'c1' } as never);
  await admin.channelSubscriptions.removeWhere({ channel: 'news' } as never);
  return { saved, devices: devices.items };
}

export async function tmph1LiveActivity() {
  const { admin } = new TemporalAblyHttpClient().push;
  const broadcast = await admin.createApnsBroadcast({ messageStoragePolicy: 1 } as never);
  await admin.liveActivity.start({ recipient: { channels: ['a'] }, id: 'b1', apns: {} } as never);
  await admin.liveActivity.update({ id: 'b1', apns: {} } as never);
  await admin.liveActivity.end({ id: 'b1', apns: {} } as never);
  return broadcast;
}

export async function tmph2InvalidPushArguments() {
  const { admin } = new TemporalAblyHttpClient().push;
  return [
    await captureError(() => admin.publish(null, { notification: {} })),
    await captureError(() => admin.publish({ clientId: 'c1' }, 'payload')),
    await captureError(() => admin.liveActivity.start({ id: 'b1', apns: {} } as never)),
    await captureError(() => admin.deviceRegistrations.save([] as never)),
    await captureError(() => admin.channelSubscriptions.removeWhere(null as never)),
    await captureError(() => admin.deviceRegistrations.get(null as never)),
  ];
}
