/**
 * The relay harness of the Temporal UTS (uts/temporal/helpers/relay_harness.md in the specification repo): a fake
 * channel pool, a scripted fake source, and recording adapters.
 */

import type { RealtimeChannelPool, RealtimePublisherChannel } from '@ably/pubsub-server';
import type { RelayEvents, RelaySource } from '../../../src/platform/temporal/src/worker/relay/activity';
import type {
  RelayAdapter,
  RelayAdapterFactory,
  RelayEvent,
} from '../../../src/platform/temporal/src/worker/relay/adapter';

export class FakeChannel {
  readonly published: { name: string; data: unknown }[] = [];
  released = 0;
  private held: (() => void)[] | undefined;
  private failure: { error: unknown } | undefined;

  constructor(readonly name: string) {}

  publish(name: string, data: unknown): Promise<void> {
    this.published.push({ name, data });
    if (this.failure) {
      return Promise.reject(this.failure.error);
    }
    if (this.held) {
      const held = this.held;
      return new Promise((resolve) => held.push(resolve));
    }
    return Promise.resolve();
  }

  release(): void {
    this.released++;
  }

  holdPublishes(): void {
    this.held = [];
  }

  releasePublishes(): void {
    const held = this.held ?? [];
    this.held = undefined;
    held.forEach((resolve) => resolve());
  }

  failPublishesWith(error: unknown): void {
    this.failure = { error };
  }

  /** The channel, as the relay sees it. */
  get asChannel(): RealtimePublisherChannel {
    return this as unknown as RealtimePublisherChannel;
  }
}

export class FakePool {
  readonly channels = new Map<string, FakeChannel>();
  opened = 0;
  closed = 0;

  get(name: string): RealtimePublisherChannel {
    let channel = this.channels.get(name);
    if (!channel) {
      channel = new FakeChannel(name);
      this.channels.set(name, channel);
    }
    return channel.asChannel;
  }

  get asPool(): RealtimeChannelPool {
    return this as unknown as RealtimeChannelPool;
  }
}

export interface FakeSourceEvent {
  topic: string;
  offset: number;
  data: unknown;
}

export interface FakeSourceRun {
  runId: string;
  events: FakeSourceEvent[];
  /** The run this run led to when it closed. */
  next: { runId: string; freshStream: boolean } | null;
  /** Whether a read past the events waits for an appended event, rather than ending. */
  open: boolean;
}

export function sourceRun(
  runId: string,
  events: FakeSourceEvent[],
  options: { open?: boolean; next?: { runId: string; freshStream: boolean } | null } = {},
): FakeSourceRun {
  return { runId, events, open: options.open ?? false, next: options.next ?? null };
}

export class FakeSource {
  readonly runs = new Map<string, FakeSourceRun>();
  readonly subscriptions: { runId: string; topics: string[]; fromOffset: number }[] = [];
  /** The run ID of each wake. */
  readonly wakes: string[] = [];
  private waiting: (() => void)[] = [];

  add(run: FakeSourceRun): void {
    this.runs.set(run.runId, run);
  }

  append(runId: string, event: FakeSourceEvent): void {
    this.runs.get(runId)!.events.push(event);
    this.notify();
  }

  /** The source, as the relay activity opens it. */
  readonly source: RelaySource = {
    subscribe: async (runId, topics, fromOffset) => {
      this.subscriptions.push({ runId, topics, fromOffset });
      return {
        events: this.read(runId, topics, fromOffset),
        wake: async () => {
          this.wakes.push(runId);
          this.notify();
        },
      };
    },
    nextRun: async (runId) => this.runs.get(runId)?.next ?? undefined,
  };

  private async *read(runId: string, topics: string[], fromOffset: number): RelayEvents {
    const run = this.runs.get(runId)!;
    let index = 0;
    for (;;) {
      while (index < run.events.length) {
        const event = run.events[index++];
        if (event.offset >= fromOffset && topics.includes(event.topic)) {
          yield event;
        }
      }
      if (!run.open) {
        return;
      }
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }

  private notify(): void {
    const waiting = this.waiting;
    this.waiting = [];
    waiting.forEach((resolve) => resolve());
  }
}

export class RecordingAdapterLog {
  readonly created: { channel: string; handoff: unknown }[] = [];
  readonly calls: string[] = [];
  readonly written: RelayEvent[] = [];
}

/**
 * An adapter factory whose adapters record every call in `log`. `write()` records the event and then calls
 * `onWrite`, whose exception it throws. `flush()` and `close()` resolve with `{ handoff }`.
 */
export function recordingAdapter(
  log: RecordingAdapterLog,
  options: { onWrite?: (event: RelayEvent) => void; handoff?: unknown; withAbort?: boolean } = {},
): RelayAdapterFactory {
  const handoff = options.handoff === undefined ? 'h1' : options.handoff;
  return (channel, initial) => {
    log.created.push({ channel: (channel as unknown as { name: string }).name, handoff: initial });
    const adapter: RelayAdapter = {
      write: (event) => {
        log.calls.push(`write:${event.offset}`);
        log.written.push(event);
        options.onWrite?.(event);
      },
      flush: async () => {
        log.calls.push('flush');
        return { handoff: handoff as never };
      },
      close: async () => {
        log.calls.push('close');
        return { handoff: handoff as never };
      },
    };
    if (options.withAbort) {
      adapter.abort = () => {
        log.calls.push('abort');
      };
    }
    return adapter;
  };
}
