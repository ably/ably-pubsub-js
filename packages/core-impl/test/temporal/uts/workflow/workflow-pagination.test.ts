// Derived from uts/temporal/unit/workflow_pagination.md in the specification repo.

import { expect } from 'chai';
import { WorkflowTestEnv } from '../workflow-harness';

/** A page with links to the first, current and next pages, and the page those lead to. */
function pagedResponder(input: { params?: Record<string, unknown> }) {
  return input.params?.page === '2'
    ? { items: [{ id: 'item-2' }], links: { first: { page: '1' }, current: { page: '2' } } }
    : { items: [{ id: 'item-1' }], links: { first: { page: '1' }, current: { page: '1' }, next: { page: '2' } } };
}

function noLinksResponder() {
  return { items: [{ id: 'only' }], links: {} };
}

describe('uts/temporal/unit/workflow_pagination', function () {
  this.timeout(180_000);
  const env = new WorkflowTestEnv();

  before(async function () {
    await env.start();
  });

  after(async function () {
    await env.stop();
  });

  // UTS: temporal/unit/TMPG2c/next-page-0
  it('TMPG2 - walking the pages', async function () {
    const run = await env.runWorkflow('tmpg2NextPage', [], { 'ably.channel.history': pagedResponder });

    expect(run.result.before).to.deep.equal({ items: [{ id: 'item-1' }], hasNext: true, isLast: false });
    expect(run.result.after).to.deep.equal({ items: [{ id: 'item-2' }], hasNext: false, isLast: true });
    expect(run.result.third).to.equal(null);
    expect(run.calls).to.have.length(2);
    expect(run.calls[0].input).to.deep.equal({ channel: 'chat', params: { limit: 1 } });
    expect(run.calls[1].input).to.deep.equal({ channel: 'chat', params: { page: '2' } });
    expect(run.scheduled.map((activity) => activity.summary)).to.deep.equal([
      'history chat',
      'history chat (next page)',
    ]);
  });

  // UTS: temporal/unit/TMPG2c/related-page-input-1
  it('TMPG2c - related pages keep the rest of the input', async function () {
    const run = await env.runWorkflow('tmpg2cRelatedPageInput', [], {
      'ably.channel.getMessageVersions': pagedResponder,
      'ably.push.admin.deviceRegistrations.list': pagedResponder,
    });

    expect(run.calls[1].input).to.deep.equal({ channel: 'chat', serialOrMessage: 'serial-1', params: { page: '2' } });
    expect(run.calls[3].input).to.deep.equal({ params: { page: '2' } });
    expect(run.scheduled[3].summary).to.equal('push.admin.deviceRegistrations.list (next page)');
  });

  // UTS: temporal/unit/TMPG2d/first-current-0
  it('TMPG2d - first() and current()', async function () {
    const run = await env.runWorkflow('tmpg2dFirstCurrent', [], {
      'ably.channel.presence.get': (input) =>
        input.channel === 'nolinks' ? noLinksResponder() : pagedResponder(input),
    });

    expect(run.calls).to.have.length(4);
    expect(run.calls[1].input.params).to.deep.equal({ page: '1' });
    expect(run.calls[2].input.params).to.deep.equal({ page: '1' });
    expect(run.scheduled[1].summary).to.equal('presence.get chat (first page)');
    expect(run.scheduled[2].summary).to.equal('presence.get chat (current page)');
    for (const error of run.result) {
      expect(error.isApplicationFailure).to.equal(true);
      expect(error.type).to.equal('AblyError');
      expect(error.details.code).to.equal(40400);
      expect(error.details.statusCode).to.equal(404);
    }
  });

  // UTS: temporal/unit/TMPG4b/request-next-page-0
  it('TMPG4 - request() pages', async function () {
    const run = await env.runWorkflow('tmpg4RequestNextPage', [], {
      'ably.request': (input) =>
        input.params?.page === '2'
          ? { items: [{ n: 2 }], links: {}, statusCode: 200, success: true }
          : {
              items: [{ n: 1 }],
              links: { next: { page: '2' } },
              statusCode: 201,
              success: true,
              headers: { link: '<./x?page=2>; rel="next"' },
            },
    });

    expect({ ...run.calls[1].input, method: run.calls[1].input.method.toLowerCase() }).to.deep.equal({
      method: 'get',
      path: '/things',
      version: 3,
      params: { page: '2' },
      headers: { 'X-Custom': 'y' },
    });
    expect(run.result).to.deep.equal({
      statusCode: 200,
      items: [{ n: 2 }],
      errorCode: null,
      errorMessage: null,
      headers: {},
    });
    expect(run.scheduled[1].summary).to.equal('request POST /things (next page)');
  });
});
