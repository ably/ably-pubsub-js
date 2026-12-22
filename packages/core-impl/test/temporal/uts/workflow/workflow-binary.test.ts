// Derived from uts/temporal/unit/workflow_binary.md in the specification repo.

import { expect } from 'chai';
import { WorkflowTestEnv } from '../workflow-harness';

describe('uts/temporal/unit/workflow_binary', function () {
  this.timeout(180_000);
  const env = new WorkflowTestEnv();

  before(async function () {
    await env.start();
  });

  after(async function () {
    await env.stop();
  });

  // UTS: temporal/unit/TMPB2a/message-data-base64-0
  it('TMPB2a - binary message data is sent as base64', async function () {
    const run = await env.runWorkflow('tmpb2aMessageData');

    expect(run.calls[0].input.messages).to.deep.equal([{ name: 'bin', data: 'AQID', encoding: 'base64' }]);
    expect(run.calls[1].input.messages).to.deep.equal([
      { name: 'with-encoding', data: 'AQID', encoding: 'utf-8/base64' },
      { name: 'empty-encoding', data: 'AQID', encoding: 'base64' },
      { name: 'text', data: 'plain' },
    ]);
  });

  // UTS: temporal/unit/TMPB2b/other-message-arguments-0
  it('TMPB2b - other messages and annotations', async function () {
    const run = await env.runWorkflow('tmpb2bOtherArguments');

    expect(run.calls[0].input.specs.messages).to.deep.equal([{ data: 'AQID', encoding: 'base64' }]);
    expect(run.calls[1].input.message).to.deep.equal({ serial: 's1', data: 'AQID', encoding: 'base64' });
    expect(run.calls[2].input.serialOrMessage).to.deep.equal({ name: 'no-serial', data: 'AQID', encoding: 'base64' });
    expect(run.calls[3].input.annotation).to.deep.equal({ type: 't', data: 'AQID', encoding: 'base64' });
  });

  // UTS: temporal/unit/TMPB3/object-bytes-base64-0
  it('TMPB3 - LiveObjects bytes are sent as base64', async function () {
    const run = await env.runWorkflow('tmpb3ObjectBytes');

    expect(run.calls[0].input.operations[0].mapSet.value).to.deep.equal({ bytes: 'Bwg=' });
    expect(run.calls[0].input.operations[1].mapSet.value).to.deep.equal({ string: 's' });
    expect(run.calls[1].input.operations.mapCreate.entries).to.deep.equal({
      a: { data: { bytes: 'Bwg=' } },
      b: { data: { number: 1 } },
    });
  });

  // UTS: temporal/unit/TMPB1b/binary-elsewhere-rejected-0
  it('TMPB1b - binary data anywhere else is rejected', async function () {
    const run = await env.runWorkflow('tmpb1bBinaryElsewhere');

    for (const error of run.result) {
      expect(error.isApplicationFailure).to.equal(true);
      expect(error.type).to.equal('AblyError');
      expect(error.details.code).to.equal(40003);
      expect(error.details.statusCode).to.equal(400);
    }
    expect(run.result[0].details.message).to.contain('publish()');
    expect(run.result[0].details.message).to.contain('messages[0].data.image');
    expect(run.result[1].details.message).to.contain('request()');
    expect(run.result[1].details.message).to.contain('body.blob');
    expect(run.result[2].details.message).to.contain('payload.data.blob');
    expect(run.calls).to.have.length(0);
  });

  // UTS: temporal/unit/TMPB5a/result-data-decoded-0
  it('TMPB5 - message data in results is decoded', async function () {
    const run = await env.runWorkflow('tmpb5ResultDecoded', [], {
      'ably.channel.history': () => ({
        links: {},
        items: [
          { data: 'AQID', encoding: 'base64' },
          { data: 'AQID', encoding: 'utf-8/base64' },
          { data: 'text', encoding: null },
          { data: 'AQID', encoding: 'json' },
        ],
      }),
      'ably.channel.getMessage': () => ({ serial: 's1', data: 'Bwg=', encoding: 'base64' }),
    });
    const items = run.result.items;

    expect(items[0]).to.deep.equal({ data: { $bytes: [1, 2, 3] }, encoding: null });
    expect(items[1]).to.deep.equal({ data: { $bytes: [1, 2, 3] }, encoding: 'utf-8' });
    expect(items[2]).to.deep.equal({ data: 'text', encoding: null });
    expect(items[3]).to.deep.equal({ data: 'AQID', encoding: 'json' });
    expect(run.result.message).to.deep.equal({ data: { $bytes: [7, 8] }, encoding: null });
  });

  // UTS: temporal/unit/TMPB6/object-get-bytes-0
  it('TMPB6 - full-format object.get() decodes bytes, compact does not', async function () {
    const run = await env.runWorkflow('tmpb6ObjectGet', [], {
      'ably.channel.object.get': (input) =>
        input.params?.compact === false
          ? {
              objectId: 'root',
              map: {
                semantics: 'lww',
                entries: {
                  blob: { data: { bytes: 'Bwg=' } },
                  nested: {
                    data: {
                      objectId: 'map:1',
                      map: { semantics: 'lww', entries: { inner: { data: { bytes: 'AQID' } } } },
                    },
                  },
                  count: { data: { objectId: 'counter:1', counter: { data: { number: 1 } } } },
                },
              },
            }
          : { blob: 'Bwg=' },
    });
    const entries = run.result.full.map.entries;

    expect(entries.blob.data.bytes).to.deep.equal({ $bytes: [7, 8] });
    expect(entries.nested.data.map.entries.inner.data.bytes).to.deep.equal({ $bytes: [1, 2, 3] });
    expect(entries.count.data.counter).to.deep.equal({ data: { number: 1 } });
    expect(run.result.compact).to.deep.equal({ blob: 'Bwg=' });
    expect(run.calls[0].input).to.deep.equal({ channel: 'chat', params: { compact: false } });
  });

  // UTS: temporal/unit/TMPB7/request-base64-kept-0
  it('TMPB7 - request() results keep base64 strings', async function () {
    const run = await env.runWorkflow('tmpb7RequestBase64Kept', [], {
      'ably.request': () => ({
        items: [{ data: 'AQID', encoding: 'base64' }],
        links: {},
        statusCode: 200,
        success: true,
        headers: {},
      }),
    });

    expect(run.result).to.deep.equal([{ data: 'AQID', encoding: 'base64' }]);
  });
});
