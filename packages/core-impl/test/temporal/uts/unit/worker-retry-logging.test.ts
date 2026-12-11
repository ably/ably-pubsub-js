// Derived from uts/temporal/unit/worker_retry_logging.md in the specification repo.

import { expect } from 'chai';
import { restoreAll } from '../../../uts/helpers';
import { createActivities } from '../../../../src/platform/temporal/src/worker/activities';
import { mockAbly } from '../../unit/worker-helpers';
import type { LogEntry } from '../../unit/worker-helpers';
import { runActivity, type Observations } from '../activity-harness';

function warnings(observations: Observations): LogEntry[] {
  return observations.log.filter((line) => line.level === 'WARN');
}

describe('uts/temporal/unit/worker_retry_logging', function () {
  let activities: ReturnType<typeof createActivities>;

  beforeEach(function () {
    const { client } = mockAbly((req) => req.respond_with(200, {}), { liveObjects: true });
    activities = createActivities(client);
  });

  afterEach(function () {
    restoreAll();
  });

  // UTS: temporal/unit/TMPW7a/not-idempotent-warning-0
  it('TMPW7a - calls that Ably does not deduplicate warn on a retry', async function () {
    const cases: [keyof typeof activities, unknown][] = [
      ['ably.channel.appendMessage', { channel: 'chat', message: { serial: 's1', data: 'x' } }],
      ['ably.channel.patchMessage', { channel: 'chat', message: { serial: 's1' } }],
      ['ably.push.admin.publish', { recipient: { clientId: 'c' }, payload: { notification: {} } }],
    ];
    for (const [name, input] of cases) {
      const first = await runActivity(activities[name] as any, input, { attempt: 1 });
      expect(warnings(first.observations), name).to.deep.equal([]);
      const retry = await runActivity(activities[name] as any, input, { attempt: 2 });
      expect(warnings(retry.observations), name).to.have.length(1);
      expect(warnings(retry.observations)[0].meta.reason).to.equal('operation is not idempotent');
      expect(warnings(retry.observations)[0].message.startsWith('Ably: ')).to.equal(true);
    }
  });

  // UTS: temporal/unit/TMPW7b/no-ids-warning-0
  it('TMPW7b - retries without IDs warn', async function () {
    const cases: [keyof typeof activities, unknown][] = [
      ['ably.channel.publish', { channel: 'chat', messages: [{ id: 'b:0' }, { name: 'no-id' }] }],
      ['ably.batchPublish', { specs: [{ channels: ['a'], messages: [{ id: '' }] }] }],
      ['ably.channel.annotations.publish', { channel: 'chat', messageOrSerial: 's1', annotation: { type: 't' } }],
    ];
    for (const [name, input] of cases) {
      const { observations } = await runActivity(activities[name] as any, input, { attempt: 2 });
      expect(warnings(observations), name).to.have.length(1);
      expect(warnings(observations)[0].meta.reason).to.equal('no message IDs or idempotencyKey');
    }
  });

  // UTS: temporal/unit/TMPW7c/no-key-warning-0
  it('TMPW7c - update or delete without an idempotency key warns', async function () {
    const message = { serial: 's1', data: 'x' };
    const withoutKey = await runActivity(
      activities['ably.channel.deleteMessage'],
      { channel: 'chat', message },
      { attempt: 2 },
    );
    const withKey = await runActivity(
      activities['ably.channel.updateMessage'],
      { channel: 'chat', message, options: { idempotencyKey: 'k' } },
      { attempt: 2, scheduledTimestampMs: Date.now() - 1000 },
    );

    expect(warnings(withoutKey.observations)).to.have.length(1);
    expect(warnings(withoutKey.observations)[0].meta.reason).to.equal('no message IDs or idempotencyKey');
    expect(warnings(withKey.observations)).to.deep.equal([]);
  });

  // UTS: temporal/unit/TMPW7d/window-passed-warning-0
  it('TMPW7d - a deduplicated retry after the window warns', async function () {
    const { observations } = await runActivity(
      activities['ably.channel.publish'],
      { channel: 'chat', messages: [{ id: 'b:0' }] },
      { attempt: 3, scheduledTimestampMs: Date.now() - 180_000 },
    );

    expect(warnings(observations)).to.have.length(1);
    expect(warnings(observations)[0].meta.elapsedMs).to.be.at.least(180_000);
  });

  // UTS: temporal/unit/TMPW7e/no-warning-0
  it('TMPW7e - other activities do not warn', async function () {
    restoreAll();
    const { client } = mockAbly(
      (req) => {
        const method = req.method.toUpperCase();
        req.respond_with(200, method === 'PUT' ? { id: 'd1' } : method === 'GET' ? [] : {});
      },
      { liveObjects: true },
    );
    activities = createActivities(client);
    const cases: [keyof typeof activities, unknown][] = [
      ['ably.channel.history', { channel: 'chat' }],
      ['ably.request', { method: 'post', path: '/x', version: 3, body: {} }],
      ['ably.push.admin.deviceRegistrations.save', { argument: { id: 'd1' } }],
      [
        'ably.channel.object.publish',
        { channel: 'chat', operations: [{ id: 'b:0', objectId: 'counter:1', counterInc: { number: 1 } }] },
      ],
    ];
    for (const [name, input] of cases) {
      const { observations } = await runActivity(activities[name] as any, input, {
        attempt: 5,
        scheduledTimestampMs: Date.now() - 1000,
      });
      expect(warnings(observations), name).to.deep.equal([]);
    }
  });

  // UTS: temporal/unit/TMPW8/no-sensitive-values-0
  it('TMPW8 - log lines do not carry sensitive values', async function () {
    const publish = await runActivity(
      activities['ably.channel.publish'],
      { channel: 'secret-channel', messages: [{ name: 'n', data: 'secret-data' }] },
      { attempt: 2 },
    );
    const update = await runActivity(
      activities['ably.channel.updateMessage'],
      {
        channel: 'secret-channel',
        message: { serial: 's1', data: 'secret-data' },
        options: { idempotencyKey: 'secret-key' },
      },
      { attempt: 2, scheduledTimestampMs: Date.now() - 300_000 },
    );

    // The mock activity environment may log lines of its own, at debug level, so the test reads the warnings.
    const lines = [...warnings(publish.observations), ...warnings(update.observations)];
    expect(lines).to.have.length(2);
    for (const line of lines) {
      expect(line.message.startsWith('Ably: ')).to.equal(true);
      const text = line.message + JSON.stringify(line.meta);
      expect(text).to.not.contain('secret-channel');
      expect(text).to.not.contain('secret-data');
      expect(text).to.not.contain('secret-key');
    }
  });
});
