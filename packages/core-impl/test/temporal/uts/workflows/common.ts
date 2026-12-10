// Helpers for the UTS workflows, which run in the workflow sandbox. Values such as a Uint8Array or an error class can
// only be inspected there, so the workflows return plain JSON descriptions of them.

import { ActivityFailure, ApplicationFailure } from '@temporalio/workflow';
import { getAblyErrorDetails } from '../../../../src/platform/temporal/src/workflow.js';

/** `capture_error` of the workflow harness. */
export interface CapturedError {
  isApplicationFailure: boolean;
  isActivityFailure: boolean;
  type: string | null;
  nonRetryable: boolean | null;
  message: string;
  details: ReturnType<typeof getAblyErrorDetails>;
  activityType: string | null;
}

export async function captureError(call: () => unknown): Promise<CapturedError | null> {
  try {
    await call();
    return null;
  } catch (err) {
    const application =
      err instanceof ApplicationFailure
        ? err
        : err instanceof ActivityFailure && err.cause instanceof ApplicationFailure
          ? err.cause
          : undefined;
    return {
      isApplicationFailure: err instanceof ApplicationFailure,
      isActivityFailure: err instanceof ActivityFailure,
      type: application?.type ?? null,
      nonRetryable: application ? (application.nonRetryable ?? null) : null,
      message: (err as Error).message,
      details: getAblyErrorDetails(err),
      activityType: err instanceof ActivityFailure ? err.activityType : null,
    };
  }
}

/** A value that may be bytes, described so that the test can assert on it outside the sandbox. */
export function describeValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { $bytes: Array.from(value) };
  }
  if (Array.isArray(value)) {
    return value.map(describeValue);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, describeValue(inner)]));
  }
  return value;
}
