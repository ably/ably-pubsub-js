/**
 * The `useObject` React hook, for subscribing a component to LiveObjects state on a channel.
 *
 * ```javascript
 * import { useObject } from '@ably/pubsub-device/liveobjects/react';
 *
 * const { value, object } = useObject();
 * ```
 *
 * Register the LiveObjects plugin on the client you pass to `PubSubClientProvider`, using the plugin
 * exported from `@ably/pubsub-device/liveobjects`.
 *
 * A subpath of its own rather than part of `@ably/pubsub-device/react`, so that
 * an app which does not use LiveObjects does not pull in any of its code.
 */
export * from '../../dist/react/cjs/liveobjects/index.js';
