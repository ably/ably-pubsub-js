// The internal promise that settles when a MessageStream finishes, for the server channel pool to
// count an open stream as in flight on its channel.
//
// No public declaration describes the promise, so the cast that gives the pool typed access to it is
// confined to this module, as ./logger.ts confines the one for the implementation's Logger.

import type { MessageStream } from '@ably/pubsub-core/api';

/** Resolves when the stream finishes: when close() settles, when abort() is called, or when it stops on an error it can't repair. */
export function whenFinished(stream: MessageStream): Promise<void> {
  return (stream as MessageStream & { readonly finished: Promise<void> }).finished;
}
