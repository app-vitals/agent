/**
 * Runtime-neutral Sentry reporting for run errors.
 */
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import { RunTimeoutError } from "./types.ts";

function defaultCeilingMessage(err: RunTimeoutError): string {
  return `Session hit ceiling timeout after ${
    err.timeoutMs / 1000
  }s (expected backstop, not a bug)`;
}

/**
 * Reports an error to Sentry, downgrading an expected-ceiling
 * `RunTimeoutError` (the intentional hard-ceiling backstop firing on a
 * legitimately long-running session, not a defect) to a `captureMessage` so it
 * stays visible without creating an actionable Sentry Issue. An `idle`
 * timeout (a genuine hang) and any other error go through `captureException`.
 *
 * `describeCeiling` supplies the runtime-specific message for the ceiling
 * case; the legacy provider-named wrapper delegates here with its
 * own wording and keeps its name.
 */
export function reportRunError(
  sentryClient: ErrorCapturingClient | undefined,
  err: unknown,
  describeCeiling: (err: RunTimeoutError) => string = defaultCeilingMessage,
): void {
  if (err instanceof RunTimeoutError && err.reason === "ceiling") {
    sentryClient?.captureMessage?.(describeCeiling(err));
    return;
  }
  sentryClient?.captureException(err);
}
