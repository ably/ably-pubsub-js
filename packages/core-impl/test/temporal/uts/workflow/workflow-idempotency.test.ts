// Derived from uts/temporal/unit/workflow_idempotency.md in the specification repo.

import { expect } from 'chai';
import { splitId, UUID_PATTERN, WorkflowTestEnv } from '../workflow-harness';

describe('uts/temporal/unit/workflow_idempotency', function () {
  this.timeout(180_000);
  const env = new WorkflowTestEnv();

  before(async function () {
    await env.start();
  });

  after(async function () {
    await env.stop();
  });

  // UTS: temporal/unit/TMPI2/generated-message-ids-0
  it('TMPI2 - publish() assigns message IDs', async function () {
    const run = await env.runWorkflow('tmpi2GeneratedIds');
    const first = run.calls[0].input.messages.map((m: { id: string }) => splitId(m.id));
    const second = run.calls[1].input.messages.map((m: { id: string }) => splitId(m.id));

    expect(first.map((id: { index: number }) => id.index)).to.deep.equal([0, 1, 2]);
    expect(first.every((id: { base: string }) => id.base === first[0].base)).to.equal(true);
    expect(first[0].base).to.match(UUID_PATTERN);
    expect(second).to.have.length(1);
    expect(second[0].index).to.equal(0);
    expect(second[0].base).to.match(UUID_PATTERN);
    expect(second[0].base).to.not.equal(first[0].base);
  });

  // UTS: temporal/unit/TMPI2/caller-ids-kept-1
  it('TMPI2 - messages with IDs are sent as they are', async function () {
    const run = await env.runWorkflow('tmpi2CallerIdsKept');

    expect(run.calls[0].input.messages).to.deep.equal([{ name: 'a', id: 'mine' }, { name: 'b' }]);
    expect(splitId(run.calls[1].input.messages[0].id).base).to.match(UUID_PATTERN);
  });

  // UTS: temporal/unit/TMPI1e/disabled-no-keys-0
  it('TMPI1e - idempotent publishing disabled', async function () {
    const run = await env.runWorkflow('tmpi1eDisabled');

    expect(run.calls[0].input.messages).to.deep.equal([{ name: 'a', data: 'x' }]);
    expect(run.calls[1].input.options ?? null).to.equal(null);
    expect(run.calls[2].input.annotation).to.deep.equal({ type: 'reaction:distinct.v1' });
    expect(run.calls[3].input.operations).to.deep.equal({ objectId: 'counter:1', counterInc: { number: 1 } });
  });

  // UTS: temporal/unit/TMPI1a/replay-same-ids-0
  it('TMPI1a - replay derives the same IDs', async function () {
    const run = await env.runWorkflow('tmpi1aReplay');
    const replayed = await run.replayInputs();

    expect(replayed).to.deep.equal(run.calls.map((call) => call.input));
  });

  // UTS: temporal/unit/TMPI3/per-spec-bases-0
  it('TMPI3 - batchPublish() assigns IDs per spec', async function () {
    const run = await env.runWorkflow('tmpi3BatchPublish');
    const specs = run.calls[0].input.specs;
    const first = specs[0].messages.map((m: { id: string }) => splitId(m.id));

    expect(first.map((id: { index: number }) => id.index)).to.deep.equal([0, 1]);
    expect(Array.isArray(specs[1].messages)).to.equal(false);
    expect(splitId(specs[1].messages.id).index).to.equal(0);
    expect(splitId(specs[1].messages.id).base).to.not.equal(first[0].base);
    expect(specs[2].messages).to.deep.equal([{ name: 'w', id: 'mine' }]);
  });

  // UTS: temporal/unit/TMPI4/idempotency-key-0
  it('TMPI4 - updateMessage() and deleteMessage() get an idempotency key', async function () {
    const run = await env.runWorkflow('tmpi4IdempotencyKey');

    expect(run.calls[0].input.options.p).to.equal('1');
    expect(run.calls[0].input.options.idempotencyKey).to.match(UUID_PATTERN);
    expect(run.calls[1].input.options.idempotencyKey).to.match(UUID_PATTERN);
    expect(run.calls[1].input.options.idempotencyKey).to.not.equal(run.calls[0].input.options.idempotencyKey);
    expect(run.calls[2].input.options).to.deep.equal({ idempotencyKey: 'mine' });
  });

  // UTS: temporal/unit/TMPI5/no-key-for-append-0
  it('TMPI5 - appendMessage() and patchMessage() get no key', async function () {
    const run = await env.runWorkflow('tmpi5NoKeyForAppend');

    expect(run.calls[0].input.options ?? null).to.equal(null);
    expect(run.calls[1].input.options).to.deep.equal({ p: '1' });
  });

  // UTS: temporal/unit/TMPI6/annotation-id-0
  it('TMPI6 - annotations get an ID', async function () {
    const run = await env.runWorkflow('tmpi6AnnotationId');
    const id = splitId(run.calls[0].input.annotation.id);

    expect(id.base).to.match(UUID_PATTERN);
    expect(id.index).to.equal(0);
    expect(run.calls[1].input.annotation.id).to.equal('mine');
  });

  // UTS: temporal/unit/TMPI7c/operation-ids-0
  it('TMPI7c - object.publish() assigns operation IDs', async function () {
    const run = await env.runWorkflow('tmpi7cOperationIds');
    const ids = run.calls[0].input.operations.map((op: { id: string }) => splitId(op.id));

    expect(ids.map((id: { index: number }) => id.index)).to.deep.equal([0, 1]);
    expect(ids[0].base).to.match(UUID_PATTERN);
    expect(ids[1].base).to.equal(ids[0].base);
  });

  // UTS: temporal/unit/TMPI7a/not-deduplicated-rejected-0
  it('TMPI7a - operations that cannot be deduplicated are rejected', async function () {
    const run = await env.runWorkflow('tmpi7aNotDeduplicated');

    for (const error of run.result) {
      expect(error.isApplicationFailure).to.equal(true);
      expect(error.type).to.equal('AblyError');
      expect(error.details.code).to.equal(40003);
      expect(error.details.statusCode).to.equal(400);
    }
    expect(run.result[1].details.message).to.contain('operations[1]');
    expect(run.calls).to.have.length(0);
  });

  // UTS: temporal/unit/TMPI7a/caller-id-or-disabled-1
  it('TMPI7a - not checked when an operation has an ID or idempotency is off for the call', async function () {
    const run = await env.runWorkflow('tmpi7aCallerIdOrDisabled');

    expect(run.calls).to.have.length(3);
    expect(run.calls[0].input.operations).to.deep.equal({ path: 'votes', counterCreate: { count: 0 }, id: 'mine' });
    expect(run.calls[1].input.operations).to.deep.equal({ path: 'votes', counterCreate: { count: 0 } });
    expect(splitId(run.calls[2].input.operations.id).base).to.match(UUID_PATTERN);
  });

  // UTS: temporal/unit/TMPB8/caller-objects-unmodified-0
  it("TMPB8 - the caller's objects are not modified", async function () {
    const run = await env.runWorkflow('tmpb8CallerObjectsUnmodified');

    expect(run.result).to.deep.equal({
      message: { name: 'a', data: { $bytes: [1, 2] } },
      options: { p: '1' },
      annotation: { type: 'reaction:distinct.v1' },
      operation: { objectId: 'counter:1', counterInc: { number: 1 } },
    });
  });
});
