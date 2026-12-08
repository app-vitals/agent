# Plan: consumer-smoke-admin-encryption-key

Home repo: app-vitals/agent. Pass 1 — 2026-12-08. No spec file (verbal request).

## Problem
The Consumer smoke job in the Release workflow fails on every tag release; none of the last 34 tag-triggered Release runs succeeded (latest v1.178.0, e.g. run 47866114080 for v1.176.0). The admin boot step fails:

    error: SHIPWRIGHT_ENCRYPTION_KEY is required when NODE_ENV=production.
    [consumer-smoke] boot admin ghcr.io/app-vitals/agent-admin:1.176.0: FAIL (never logged "[admin] starting admin service" (exit 1))

#476 (3dac7c8, 2026-12-05) added the guard, first shipped in v1.137.0. `buildDockerRunArgs` in `scripts/consumer-smoke.ts` passes only `AGENT_HOME` for the admin boot. PR CI is green because it runs consumer smoke with `--no-admin-boot`.

Downstream impact: task security-audit-phase8-audit-trail-2.3 is blocked on "Post-merge CI failed" (run 47851293863, v1.174.0), which is this failure.

## Design
In `buildDockerRunArgs`, for `kind === "admin"` only, add `-e SHIPWRIGHT_ENCRYPTION_KEY=<random 32-byte hex>` generated per run. Agent boot unchanged. Chosen over `SHIPWRIGHT_ALLOW_PLAINTEXT_ENV=true` because it exercises the production key path.

## Tasks
| Task | Depends on | HITL |
|---|---|---|
| consumer-smoke-admin-encryption-key-1.1 — fix: pass a throwaway encryption key when booting the admin image in consumer smoke | — | |

Dependency map: [START] -> 1.1. Safe to deploy standalone: yes (test harness only, no interface change).

## Decision Log
- Fix approach: throwaway SHIPWRIGHT_ENCRYPTION_KEY (confirmed by Dan) over plaintext opt-out.
- No verify follow-up task: a re-blocked task is the failure signal.
- Not planned: running admin boot in PR CI (offered, not requested).
