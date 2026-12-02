# Plan: agent-ci-main-recovery

Repo: `app-vitals/agent`. Spec: `planning/agent-ci-main-recovery/PRODUCT-SPEC.md`.

## Pass 1 — 2026-12-02 — specs 1

### Design

**Business logic.** `runtime/boot.ts` logs `[agent] ready` immediately after the `process.on("SIGTERM")` and `process.on("SIGINT")` registrations at the end of `startAgent`. No other behavior changes.

**Tests.** In `runtime/boot.integration.test.ts`, `shutdownAndWait` (the one helper that sends the signal) first awaits `b.waitFor("[agent] ready")`. A second, linux-only unit test in `runtime/process-hardening.unit.test.ts` calls `makeProcessNonDumpable()` with no injected `prctl`, so the real `realPrctl()` runs in the instrumented test process and its lines (19-28) are counted by the merged lcov. The test process becomes non-dumpable for the rest of the run; a process can always read its own `/proc` entries, and children reset dumpability on exec, so other tests are unaffected.

**APIs, DB, Views/UX**: none.

### Test reasoning

- **integration**: the Step 8 shutdown tests now wait for a marker emitted after registration.
- **unit**: the real-prctl test.

### Breaking Change Scan

Additive: one new log line and test changes. Safe to deploy standalone: yes.

### Tasks

| Task | Title | Layer | Hours | Complexity | Model | Depends on |
|------|-------|-------|-------|------------|-------|------------|
| agent-ci-main-recovery-1.1 | fix: log readiness after shutdown handlers register and wait for it in shutdown tests | Background | 1 | 2 | haiku | — |
| agent-ci-main-recovery-1.2 | test: cover the real prctl path in-process to restore the coverage minimum | Shared | 1 | 1 | haiku | — |
| agent-ci-main-recovery-2.1 | chore: unblock the env-hardening tasks once main is green (HITL) | CLI | 1 | 1 | haiku | 1.1, 1.2 |

### Dependency Map

```
[START]
  ├─ agent-ci-main-recovery-1.1: shutdown test race (no deps)
  ├─ agent-ci-main-recovery-1.2: cover realPrctl (no deps)
  └─ agent-ci-main-recovery-2.1: unblock (HITL; needs 1.1, 1.2)
```

### Follow-ups (not queued)

- The coverage minimum sits at the exact current floor (94.9), so any small uncovered addition trips it. Worth deciding whether to keep it as a ratchet or add a margin; not changed here.

### Decision Log

- The race is fixed in the test helper plus a readiness log, not by moving the handlers earlier in `startAgent`, which would restructure shutdown for a test-only problem. Confirmed in chat.
- The unblock is a HITL task because the agent token cannot re-run CI and unblocking should only happen once main is green. Confirmed in chat.
