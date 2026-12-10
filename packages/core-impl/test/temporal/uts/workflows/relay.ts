// Workflows for uts/temporal/unit/relay_workflow.md and relay_start.md.

import { condition, defineQuery, defineSignal, setHandler, workflowInfo } from '@temporalio/workflow';
import { startAblyRelay, type AblyRelayOptions } from '../../../../src/platform/temporal/src/workflow.js';
import { captureError } from './common';

export { ablyRelayWorkflow } from '../../../../src/platform/temporal/src/workflow.js';

export const signalsQuery = defineQuery<unknown[]>('signals');
export const publishedQuery = defineQuery<{ topic: string; data: unknown }[]>('published');
const closeSignal = defineSignal('close');

/** Stands in for the source workflow: records each `ably.relay.completed` signal, and closes when told to. */
export async function relaySignalRecorder(): Promise<void> {
  const signals: unknown[] = [];
  let closed = false;
  setHandler(defineSignal<[unknown]>('ably.relay.completed'), (signal) => {
    signals.push(signal);
  });
  setHandler(signalsQuery, () => signals);
  setHandler(closeSignal, () => {
    closed = true;
  });
  await condition(() => closed);
}

/** A fake Workflow Stream (TMPR10) that records each publish, readable by the `published` query. */
class FakeStream {
  readonly published: { topic: string; data: unknown }[] = [];

  constructor() {
    setHandler(publishedQuery, () => this.published);
  }

  topic(name: string) {
    return { publish: (data: unknown) => this.published.push({ topic: name, data }) };
  }
}

const route = { topics: ['agent'], adapter: 'events', channel: 'chat' };

export async function tmpr5InvalidOptions(options: AblyRelayOptions) {
  return captureError(() => startAblyRelay(new FakeStream(), options));
}

export async function tmpr6StartChild() {
  await startAblyRelay(new FakeStream(), {
    routes: [route],
    checkpointBudget: 5,
    activityOptions: { heartbeatTimeout: '10 seconds' },
  });
  const { workflowId, firstExecutionRunId } = workflowInfo();
  return { workflowId, firstExecutionRunId };
}

export async function tmpr8Complete() {
  const stream = new FakeStream();
  const relay = await startAblyRelay(stream, { routes: [route] });
  const result = await relay.complete();
  const second = await captureError(() => relay.complete());
  return { result, second, published: stream.published, runId: workflowInfo().runId };
}

export async function tmpr7aIgnoreOtherSignals() {
  const relay = await startAblyRelay(new FakeStream(), { routes: [route], completeTimeoutMs: 600_000 });
  return relay.complete();
}

export async function tmpr8dCompleteTimeout() {
  const relay = await startAblyRelay(new FakeStream(), { routes: [route], completeTimeoutMs: 1000 });
  return relay.complete();
}
