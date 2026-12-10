// Derived from uts/temporal/unit/relay_adapter.md in the specification repo.

import { expect } from 'chai';
import { ApplicationFailure } from '@temporalio/common';
import * as Ably from '@ably/pubsub-core';
import { RELAY_UNSUPPORTED_EVENT_TYPE } from '../../../../src/platform/temporal/src/common/relay';
import { publishPerEvent, unsupportedRelayEvent } from '../../../../src/platform/temporal/src/worker/relay/adapter';
import { failureOf } from '../activity-harness';
import { FakeChannel } from '../relay-harness';

describe('uts/temporal/unit/relay_adapter', function () {
  let channel: FakeChannel;
  let adapter: ReturnType<ReturnType<typeof publishPerEvent>>;

  beforeEach(function () {
    channel = new FakeChannel('chat');
    adapter = publishPerEvent()(channel.asChannel, null);
  });

  // UTS: temporal/unit/TMPRD3/unsupported-event-0
  it('TMPRD3 - unsupportedRelayEvent', function () {
    const failure = unsupportedRelayEvent('binary data');

    expect(failure).to.be.instanceOf(ApplicationFailure);
    expect(failure.type).to.equal('AblyRelayUnsupportedEvent');
    expect(failure.type).to.equal(RELAY_UNSUPPORTED_EVENT_TYPE);
    expect(failure.nonRetryable).to.equal(true);
    expect(failure.message).to.equal('binary data');
  });

  // UTS: temporal/unit/TMPRD4a/publish-per-event-0
  it('TMPRD4a - write publishes one message per event', async function () {
    channel.holdPublishes();
    const resultOfWrite = adapter.write({ topic: 'agent', offset: 0, data: { text: 'a' } });
    adapter.write({ topic: 'status', offset: 1, data: 'b' });
    let settled = false;
    const flushing = adapter.flush().finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled, 'flush waits for the publishes').to.equal(false);
    channel.releasePublishes();
    const flushed = await flushing;

    expect(resultOfWrite).to.equal(undefined);
    expect(channel.published).to.deep.equal([
      { name: 'agent', data: { text: 'a' } },
      { name: 'status', data: 'b' },
    ]);
    expect(flushed).to.deep.equal({ handoff: null });
  });

  // UTS: temporal/unit/TMPRD4b/close-0
  it('TMPRD4b - close resolves as flush does', async function () {
    adapter.write({ topic: 'agent', offset: 0, data: 'a' });
    const closed = await adapter.close();

    expect(channel.published).to.have.length(1);
    expect(closed).to.deep.equal({ handoff: null });
  });

  // UTS: temporal/unit/TMPRD4c/publish-failure-0
  it('TMPRD4c - a failed publish fails the adapter', async function () {
    const publishError = new Ably.ErrorInfo('rejected', 40160, 401);
    channel.failPublishesWith(publishError);

    adapter.write({ topic: 'agent', offset: 0, data: 'a' });
    const flushError = await failureOf(adapter.flush());
    let writeError: unknown;
    try {
      adapter.write({ topic: 'agent', offset: 1, data: 'b' });
    } catch (err) {
      writeError = err;
    }
    const closeError = await failureOf(Promise.resolve().then(() => adapter.close()));

    expect(flushError).to.equal(publishError);
    expect(writeError).to.equal(publishError);
    expect(closeError).to.equal(publishError);
  });

  // UTS: temporal/unit/TMPRD4d/after-close-0
  it('TMPRD4d - calls after close throw', async function () {
    await adapter.close();
    let writeError: unknown;
    try {
      adapter.write({ topic: 'agent', offset: 0, data: 'a' });
    } catch (err) {
      writeError = err;
    }
    const flushError = await failureOf(Promise.resolve().then(() => adapter.flush()));
    const closeError = await failureOf(Promise.resolve().then(() => adapter.close()));

    expect(channel.published).to.deep.equal([]);
    expect(writeError).to.not.equal(undefined);
    expect(flushError).to.not.equal(undefined);
    expect(closeError).to.not.equal(undefined);
  });

  // UTS: temporal/unit/TMPRD4e/no-abort-0
  it('TMPRD4e - no abort', function () {
    expect(adapter.abort).to.equal(undefined);
  });
});
