# Plan: consumer-smoke-resilience

## Pass 1 — 2026-12-11 — specs none (verbal description)

### Background
Main at 251cc1e (#715) went red: "packed consumer smoke" and "chat docker build" failed with `bun add failed`
about 2s in. #715 touched only shell scripts, a test and docs, and passed both jobs on its PR run. Rerunning
the failed jobs on main passed (attempt 2), so this is treated as a transient flake. Release failed as a dependent
because its `wait` job gates on CI; that is correct behaviour, and the next push to main releases everything unreleased.

### Design
`scripts/consumer-smoke.ts` `install()` has two paths. The registry path uses `retryBunAdd` (30 attempts x 20s,
logs the last stderr line). The `--pack` tarball path makes one attempt with `quiet=true`, so a failure leaves no
diagnosis. Route the tarball path through `retryBunAdd` with a small budget (3 attempts, 5s delay, far below the
registry defaults, since local tarballs need no propagation wait) and log stderr on each failed attempt.
Add named constants for the pack budget next to `BUN_ADD_ATTEMPTS`.

### Tasks
| Task | Title | Depends on | HITL |
|---|---|---|---|
| consumer-smoke-resilience-1.1 | fix: retry and log bun add in consumer-smoke pack path | — | |

Safe to deploy standalone: yes (CI script only; no interface changes).

### Not carried
- Release defect: no task. `wait` gating on CI is correct; the skipped release self-heals on the next main push. Operator reruns Release 48717372659 manually.
- Unblocking credential-hiding-14.3 is a task-store retry, not code.
