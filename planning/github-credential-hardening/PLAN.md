# Plan: GitHub credential hardening

Spec: `PRODUCT-SPEC.md` (spec 1). Priority: medium.

## Design

**Installation tokens.** `runtime/setup-github-auth.ts` and `runtime/github-installations.ts`: every mint path passes the repo limit from `runtime/github-token-repo-limits.ts`. A path that cannot resolve a limit publishes no token and retries.

**GitHub App checks.** All three add paths (two in `admin/src/github-provisioning-service.ts`, one in `admin/src/agents-api.ts`) run one shared check of the key, permissions and repo coverage, reusing `github-app-api.ts` and `github-lookup-client.ts`. Results are warnings on the GitHub card (`admin-ui-github-apps-card.ts`).

**Removed env vars.** `runtime/anthropic-federation-guard.ts` `applyEnvToProcess` only adds and overwrites. The runtime tracks which keys came from the config bundle and removes those that disappear, leaving deployment-provided values alone.

**PAT storage.** `GH_TOKEN` joins the runtime credential record (`admin/src/agent-runtime-credentials.ts`). The runtime reads it from the record, falling back to the bundle during migration, and passes it to the credential broker without placing it in `process.env`. Other readers are updated to use the same source. Agents without brokered git/gh routes keep working as they do today.

**PAT removal.** From 3.2, env writes mirror `GH_TOKEN` into the record, removals included. From 3.3, cleaning up an env copy must not delete the record PAT:
- PAT connect and the script's env-copy delete step (used by 3.4) write the env store directly, bypassing mirroring. 3.4 does not use the env delete route or editor.
- A bulk env replace mirrors a `GH_TOKEN` removal only if the env held it, so omitting it for a migrated agent keeps the PAT.

A user removing an existing env copy still removes both. The runtime credential delete route removes a PAT held only in the record.

**No schema change** is expected beyond the accepted record names.

## Tests
Per `docs/test-readiness/test-system.md`: unit for pure logic, integration for runtime setup and admin with Postgres, smoke for admin routes and pages. No new e2e journeys.

## Breaking change safety
PAT storage follows add → migrate → remove: 3.2 and 3.3 add the record while the bundle still works, 3.4 migrates, 3.5 removes the fallback, 3.6 removes migration code. 3.5 is breaking for any PAT agent not yet migrated.

## Tasks

| Task | Title | Depends on | HITL |
|---|---|---|---|
| 1.1 | Confirm repo selection coverage (done at planning time) | — | yes |
| 1.2 | Apply the repo limit consistently to installation tokens | — | |
| 2.1 | Check App permissions and repo coverage on add | — | |
| 2.2 | Show App gaps on the GitHub card | 2.1 | |
| 3.1 | Drop removed env vars from the running process | — | |
| 3.2 | Load the PAT from the runtime credential record | — | |
| 3.3 | Store connected PATs in the record, with a migration script | 3.2 deployed | |
| 3.4 | Move existing PATs into the record | 3.1 deployed, 3.3 deployed | yes |
| 3.5 | Remove the env fallback | 3.4 | |
| 3.6 | Remove the migration script and migration-only code | 3.5 | |

2.1 and 2.2 share one branch.

## Dependency map

```
[START]
  ├─ 1.1 coverage check (done)
  ├─ 1.2 repo limit
  ├─ 2.1 App checks ─ 2.2 card
  ├─ 3.1 removed env vars ────────────┐
  └─ 3.2 runtime record ─ 3.3 admin ──┴─ 3.4 migrate ─ 3.5 remove fallback ─ 3.6 cleanup
```
