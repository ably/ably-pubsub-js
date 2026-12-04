import type { RealtimeChannelPool } from '@ably/pubsub-server';
import { SimplePlugin } from '@temporalio/plugin';
import { version } from '../../version.js';
import type { RelayAdapterFactory } from './adapter.js';
import { createRelayActivities } from './activity.js';

/** Options for {@link AblyRelayPlugin}. */
export interface AblyRelayPluginOptions {
  /**
   * The realtime channel pool that the relay publishes through, from `createRealtimeChannelPool` in
   * `@ably/pubsub-server`. The plugin borrows it: open it before the worker runs, and close it once the worker has
   * shut down.
   */
  pool: RealtimeChannelPool;
  /**
   * The adapters that routes can use, keyed by the name a route gives in its `adapter`. Register the same names on
   * every worker that polls the relay's task queue.
   */
  adapters: Record<string, RelayAdapterFactory>;
}

/**
 * A Temporal worker plugin that registers the relay activity, which relays a workflow's Workflow Stream to Ably
 * channels.
 *
 * The activity is registered under a name that starts with `ably.`, like the activities of `AblyHttpPlugin`, so do not
 * give your own activities names that start with `ably.`.
 */
export class AblyRelayPlugin extends SimplePlugin {
  /**
   * @param options - The channel pool to publish through, and the adapters that routes can use.
   * @throws `TypeError` if `options.pool` is not a channel pool, or `options.adapters` is not an object of functions.
   */
  constructor(options: AblyRelayPluginOptions) {
    const { pool, adapters } = validateOptions(options);
    super({
      name: 'AblyRelayPlugin',
      version,
      activities: createRelayActivities(pool, adapters),
    });
  }
}

function validateOptions(options: AblyRelayPluginOptions | undefined): AblyRelayPluginOptions {
  const pool: unknown = options?.pool;
  if (typeof (pool as Partial<RealtimeChannelPool> | null)?.get !== 'function') {
    throw new TypeError(
      'AblyRelayPlugin options do not include a realtime channel pool in `pool`. Create one with `createRealtimeChannelPool` from `@ably/pubsub-server`, open it, and pass it, for example `new AblyRelayPlugin({ pool, adapters: { events: publishPerEvent() } })`.',
    );
  }
  const adapters: unknown = options?.adapters;
  if (typeof adapters !== 'object' || adapters === null || Array.isArray(adapters)) {
    throw new TypeError(
      'AblyRelayPlugin options do not include an object of adapter factories in `adapters`. Pass the adapters that routes can use, keyed by name, for example `{ events: publishPerEvent() }`.',
    );
  }
  for (const [name, factory] of Object.entries(adapters)) {
    if (typeof factory !== 'function') {
      throw new TypeError(
        `AblyRelayPlugin's adapter "${name}" is not a function. Pass an adapter factory, such as the one \`publishPerEvent()\` returns.`,
      );
    }
  }
  return { pool: pool as RealtimeChannelPool, adapters: adapters as Record<string, RelayAdapterFactory> };
}
