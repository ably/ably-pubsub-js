// Derived from uts/temporal/unit/worker_failures.md in the specification repo.

import { expect } from 'chai';
import { ApplicationFailure, CancelledFailure } from '@temporalio/common';
import { restoreAll } from '../../../uts/helpers';
import type { PendingRequest } from '../../../uts/mock_http';
import { createActivities } from '../../../../src/platform/temporal/src/worker/activities';
import { mockAbly } from '../../unit/worker-helpers';
import { failureOf, pollUntil, runActivity, sleep, startActivity } from '../activity-harness';

function errorResponse(statusCode: number, code: number, message: string) {
  return (req: PendingRequest) =>
    req.respond_with(statusCode, { error: { code, statusCode, message } }, { 'x-ably-errorcode': String(code) });
}

describe('uts/temporal/unit/worker_failures', function () {
  afterEach(function () {
    restoreAll();
  });

  // UTS: temporal/unit/TMPW4b/client-error-non-retryable-0
  it("TMPW4b - a 4xx error fails non-retryably with the error's details", async function () {
    const { client } = mockAbly(errorResponse(401, 40160, 'Not permitted'));
    const activities = createActivities(client);

    const failure = await failureOf(runActivity(activities['ably.channel.status'], { channel: 'chat' }));

    expect(failure).to.be.instanceOf(ApplicationFailure);
    expect(failure.type).to.equal('AblyError');
    expect(failure.message).to.equal('Not permitted');
    expect(failure.nonRetryable).to.equal(true);
    expect(failure.details[0].code).to.equal(40160);
    expect(failure.details[0].statusCode).to.equal(401);
    expect(failure.details[0].message).to.equal('Not permitted');
  });

  // UTS: temporal/unit/TMPW4a/retryable-statuses-0
  it('TMPW4a - retryable errors', async function () {
    for (const [statusCode, code] of [
      [500, 50000],
      [503, 50003],
      [408, 40800],
      [429, 42910],
    ]) {
      const { client } = mockAbly(errorResponse(statusCode, code, 'x'));
      const failure = await failureOf(
        runActivity(createActivities(client)['ably.channel.status'], { channel: 'chat' }),
      );
      expect(failure.type, String(statusCode)).to.equal('AblyError');
      expect(failure.nonRetryable, String(statusCode)).to.equal(false);
      expect(failure.details[0].statusCode).to.equal(statusCode);
      restoreAll();
    }
  });

  // UTS: temporal/unit/TMPW4a/auth-callback-retryable-1
  it('TMPW4a - a failed authCallback is retryable', async function () {
    const { client } = mockAbly((req) => req.respond_with(200, {}), {
      clientOptions: {
        key: undefined,
        authCallback: (_params: unknown, callback: (err: string, token: null) => void) =>
          callback('auth server unreachable', null),
      },
    });
    const activities = createActivities(client);

    const failure = await failureOf(runActivity(activities['ably.channel.status'], { channel: 'chat' }));

    expect(failure.type).to.equal('AblyError');
    expect(failure.details[0].code).to.equal(40170);
    expect(failure.nonRetryable).to.equal(false);
  });

  // UTS: temporal/unit/TMPF2a/null-code-0
  it('TMPF2a - an error response without an Ably code', async function () {
    // Adapted: the UTS mock HTTP client derives a code of status * 100 for an error response without an Ably error
    // body. ably-js's Node HTTP client reports NaN for one without an X-Ably-Errorcode header, so the response is
    // resolved with the error that client produces.
    const { client } = mockAbly(
      (req) =>
        req._resolve!({
          error: { message: 'Bad Gateway', code: NaN, statusCode: 502 } as any,
          body: '<html>Bad Gateway</html>',
          headers: { 'content-type': 'text/html' },
          unpacked: false,
          statusCode: 502,
        }),
      { clientOptions: { fallbackHosts: [] } },
    );
    const activities = createActivities(client);

    const failure = await failureOf(runActivity(activities['ably.time'], null));

    expect(failure.type).to.equal('AblyError');
    expect(failure.details[0].code).to.equal(null);
    expect(failure.details[0].statusCode).to.equal(502);
    expect(failure.nonRetryable).to.equal(false);
  });

  // UTS: temporal/unit/TMPW4d/network-failure-0
  it('TMPW4d - a network failure is retryable', async function () {
    const { client } = mockAbly((req) => req.respond_with(200, [1]), { refuseConnections: true });
    const activities = createActivities(client);

    const failure = await failureOf(runActivity(activities['ably.time'], null));

    const retryable =
      !(failure instanceof ApplicationFailure) || (failure.type === 'AblyError' && failure.nonRetryable === false);
    expect(retryable).to.equal(true);
  });

  // UTS: temporal/unit/TMPW5/heartbeat-half-timeout-0
  it('TMPW5 - heartbeats while waiting', async function () {
    // Real time, as the UTS allows: a heartbeatTimeout of 100 ms heartbeats every 50 ms.
    const held: PendingRequest[] = [];
    const { client } = mockAbly((req) => held.push(req));
    const activities = createActivities(client);

    const withTimeout = startActivity(activities['ably.time'], null, { heartbeatTimeoutMs: 100 });
    await pollUntil(() => held.length === 1);
    await sleep(210);
    held[0].respond_with(200, [1]);
    await withTimeout.result;
    const count = withTimeout.observations.heartbeats.length;
    await sleep(100);

    const withoutTimeout = startActivity(activities['ably.time'], null, {});
    await pollUntil(() => held.length === 2);
    await sleep(210);
    held[1].respond_with(200, [1]);
    await withoutTimeout.result;

    expect(count).to.be.at.least(3);
    expect(withTimeout.observations.heartbeats.length, 'no heartbeat once settled').to.equal(count);
    expect(withoutTimeout.observations.heartbeats).to.have.length(0);
  });

  // UTS: temporal/unit/TMPW6/cancelled-not-ably-error-0
  it('TMPW6 - cancellation wins over the Ably error', async function () {
    const held: PendingRequest[] = [];
    let failAll = false;
    const fail = (req: PendingRequest) =>
      req.respond_with(500, { error: { code: 50000, statusCode: 500, message: 'x' } });
    // Once the first request has failed, the client tries the fallback hosts, which fail at once.
    const { client } = mockAbly((req) => (failAll ? fail(req) : held.push(req)));
    const activities = createActivities(client);

    const run = startActivity(activities['ably.channel.status'], { channel: 'chat' });
    await pollUntil(() => held.length === 1);
    run.observations.cancel('CANCELLED');
    failAll = true;
    fail(held[0]);
    const failure = await failureOf(run.result);

    expect(failure).to.be.instanceOf(CancelledFailure);
    expect((failure as { type?: string }).type).to.not.equal('AblyError');
  });
});
