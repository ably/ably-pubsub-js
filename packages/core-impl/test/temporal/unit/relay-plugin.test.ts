import { expect } from 'chai';
import type { RealtimeChannelPool } from '@ably/pubsub-server';
import type { WorkerOptions } from '@temporalio/worker';
import { RELAY_ACTIVITY_NAME } from '../../../src/platform/temporal/src/common/relay';
import { publishPerEvent, type RelayAdapterFactory } from '../../../src/platform/temporal/src/worker/relay/adapter';
import { AblyRelayPlugin } from '../../../src/platform/temporal/src/worker/relay/plugin';

const pool = { get: () => undefined } as unknown as RealtimeChannelPool;

describe('temporal/worker/relay/plugin', function () {
  it('registers the relay activity alongside the worker activities', function () {
    const plugin = new AblyRelayPlugin({ pool, adapters: { events: publishPerEvent() } });
    const mine = async () => {};

    const options = plugin.configureWorker({ taskQueue: 'test', activities: { mine } } as WorkerOptions);

    expect(options.activities).to.have.all.keys('mine', RELAY_ACTIVITY_NAME);
  });

  it('accepts an adapter factory typed for the event data it expects', function () {
    // A compile-time check: a factory with a narrower event type registers alongside untyped ones.
    const typed: RelayAdapterFactory<{ text: string }> = (channel, handoff) => {
      const adapter = publishPerEvent()(channel, handoff);
      return { ...adapter, write: (event) => adapter.write({ ...event, data: event.data.text }) };
    };

    expect(() => new AblyRelayPlugin({ pool, adapters: { typed, events: publishPerEvent() } })).not.to.throw();
  });

  it('throws a TypeError naming `pool` when it is not a channel pool', function () {
    expect(() => new AblyRelayPlugin({ adapters: {} } as never)).to.throw(TypeError, '`pool`');
  });

  it('throws a TypeError naming `adapters` when it is not an object', function () {
    expect(() => new AblyRelayPlugin({ pool } as never)).to.throw(TypeError, '`adapters`');
    expect(() => new AblyRelayPlugin({ pool, adapters: [] } as never)).to.throw(TypeError, '`adapters`');
  });

  it('throws a TypeError naming the adapter whose factory is not a function', function () {
    expect(() => new AblyRelayPlugin({ pool, adapters: { events: {} } } as never)).to.throw(TypeError, '"events"');
  });
});
