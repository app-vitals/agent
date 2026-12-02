# Restore a green main and unblock the env-hardening tasks

## Problem

Main's CI is red and two tasks of the `agent-env-secret-hardening` session are blocked.

- **Coverage gate.** After the non-dumpable change merged, the all-layer coverage minimum job reports merged line coverage of 37677/39702 lines, 94.8996%, against a minimum of 94.9. It misses by one line. The nine uncovered lines are all `realPrctl()` in `runtime/process-hardening.ts` (lines 19-28): the smoke test runs it in a child process, which the merged lcov does not see.
- **Flaky shutdown test.** The integration test "startAgent — graceful shutdown (Step 8)" sends SIGTERM or SIGINT after waiting for an earlier log line, but `process.on("SIGTERM")` and `process.on("SIGINT")` are registered at the very end of `startAgent` (`runtime/boot.ts`, lines 1000-1001). On a loaded runner the signal can arrive first and kill the process with no handler. The test helper `shutdownAndWait` is the single place that sends the signal. This blocks the PR for task `agent-env-secret-hardening-1.2`, and the agent token cannot re-run CI.

## Goals

- Main's CI is green and stays green.
- The shutdown tests no longer race the handler registration.
- The two blocked tasks are unblocked and their PR's CI re-run.

## Non-goals

- Moving the signal handlers earlier in `startAgent`. A signal during boot terminating the process immediately is acceptable; the race is in the test's synchronization.
- Raising or lowering the coverage minimum.

## Success criteria

- The all-layer coverage minimum job passes on main (merged line coverage at least 94.9%).
- The shutdown tests wait for a log line emitted after the handlers are registered.
- `agent-env-secret-hardening-1.2` and `agent-env-secret-hardening-1.3` are unblocked in the task store and their PR's CI is re-run.
