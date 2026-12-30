/**
 * Runtime-neutral Sentry reporting for run errors.
 */
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import { isLoginRejectedError, RunTimeoutError } from "./types.ts";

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
 * A rejected login (401) is not reported at all: it is a condition of the
 * agent, recorded once per outage by agent-conditions.ts, not a defect.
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
  if (isLoginRejectedError(err)) return;
  if (err instanceof RunTimeoutError && err.reason === "ceiling") {
    sentryClient?.captureMessage?.(describeCeiling(err));
    return;
  }
  sentryClient?.captureException(err);
}
