// Derived from uts/temporal/unit/failures.md in the specification repo.

import { expect } from 'chai';
import { WorkflowFailedError } from '@temporalio/client';
import { ActivityFailure, ApplicationFailure, RetryState } from '@temporalio/common';
import * as WorkerSide from '../../../../src/platform/temporal/src/index';
import * as WorkflowSide from '../../../../src/platform/temporal/src/workflow';

const DETAILS = { code: 40160, statusCode: 401, message: 'Not permitted', href: 'https://help.ably.io/error/40160' };

function ablyApplicationFailure(details: object): ApplicationFailure {
  return ApplicationFailure.create({
    type: 'AblyError',
    message: (details as { message: string }).message,
    nonRetryable: true,
    details: [details],
  });
}

function activityFailure(cause: Error): ActivityFailure {
  return new ActivityFailure(
    'activity failed',
    'ably.channel.publish',
    '1',
    RetryState.NON_RETRYABLE_FAILURE,
    'worker',
    cause,
  );
}

describe('uts/temporal/unit/failures', function () {
  // UTS: temporal/unit/TMPF1a/ably-error-type-0
  it('TMPF1a - ABLY_ERROR_TYPE', function () {
    expect(WorkflowSide.ABLY_ERROR_TYPE).to.equal('AblyError');
    expect(WorkerSide.ABLY_ERROR_TYPE).to.equal('AblyError');
    expect(WorkflowSide.getAblyErrorDetails).to.be.a('function');
    expect(WorkerSide.getAblyErrorDetails).to.be.a('function');
  });

  // UTS: temporal/unit/TMPF4a/activity-failure-cause-0
  it('TMPF4a - details from an activity failure', function () {
    const details = WorkflowSide.getAblyErrorDetails(activityFailure(ablyApplicationFailure(DETAILS)));
    expect(details).to.deep.equal(DETAILS);
  });

  // UTS: temporal/unit/TMPF4a/direct-and-nested-1
  it('TMPF4a - details from the failure itself and from a deeper cause', function () {
    const direct = WorkflowSide.getAblyErrorDetails(ablyApplicationFailure(DETAILS));
    const nested = WorkflowSide.getAblyErrorDetails(
      new WorkflowFailedError(
        'failed',
        activityFailure(ablyApplicationFailure(DETAILS)),
        RetryState.NON_RETRYABLE_FAILURE,
      ),
    );
    expect(direct).to.deep.equal(DETAILS);
    expect(nested).to.deep.equal(DETAILS);
  });

  // UTS: temporal/unit/TMPF4b/malformed-details-0
  it('TMPF4b - malformed details', function () {
    const cases: unknown[][] = [[], [{ code: '40160', message: 'x' }], [{ code: 40160 }], ['not an object']];
    const results = cases.map((details) =>
      WorkflowSide.getAblyErrorDetails(ApplicationFailure.create({ type: 'AblyError', message: 'x', details })),
    );
    const nullCode = WorkflowSide.getAblyErrorDetails(
      ApplicationFailure.create({ type: 'AblyError', message: 'x', details: [{ code: null, message: 'Bad gateway' }] }),
    );

    // ably-js returns undefined, JavaScript's absent value, where the spec says null.
    expect(results.every((result) => result == null)).to.equal(true);
    expect(nullCode).to.deep.equal({ code: null, message: 'Bad gateway' });
  });

  // UTS: temporal/unit/TMPF4c/not-ably-error-0
  it('TMPF4c - not an Ably error', function () {
    const otherType = WorkflowSide.getAblyErrorDetails(
      activityFailure(ApplicationFailure.create({ type: 'OtherError', message: 'x', details: [DETAILS] })),
    );
    expect(otherType ?? null).to.equal(null);
    expect(WorkflowSide.getAblyErrorDetails(new Error('boom')) ?? null).to.equal(null);
    expect(WorkflowSide.getAblyErrorDetails(null) ?? null).to.equal(null);
  });

  // UTS: temporal/unit/TMPF4d/cyclic-chain-0
  it('TMPF4d - cyclic cause chain', function () {
    const a = new Error('a') as Error & { cause?: unknown };
    const b = new Error('b') as Error & { cause?: unknown };
    a.cause = b;
    b.cause = a;
    expect(WorkflowSide.getAblyErrorDetails(a) ?? null).to.equal(null);
  });
});
