# Plan: agent-typecheck-fix-401

## Pass 1 — 2026-12-01 — specs none (verbal description)

### Problem
Main is red at 01b2543 (PR #401). `admin/src/github-sync.ts:571` passes `[...switchedOrgs]` to
`refreshChangedOrgs`, but `switchedOrgs` is not defined in `apply()` (TS2304). Selection
switching was already removed from Sync (All-repositories installs are skipped; see
`docs/github-enterprise-apps.md`), so the argument is a leftover. Typecheck failure blocks CI,
and with it every Release run ("Wait for CI"). The two coverage jobs failed on missing lcov
reports, expected to be fallout from the failed gates job.

### Design
- `GithubSyncService.apply()`: call `refreshChangedOrgs(agent, [...added, ...removed])`.
- `refreshChangedOrgs`: drop the `switchedOrgs` parameter and its loop; orgs derive from changed repos only.
- No behaviour change beyond removing the dead argument; #401's unit and integration tests do not reference switches.

### Tasks
| Task | Title | Depends on | HITL |
|---|---|---|---|
| agent-typecheck-fix-401-1.1 | fix: remove the stale switchedOrgs reference from the Sync snapshot refresh | — | |

Dependency map: `[START] └─ agent-typecheck-fix-401-1.1 (no deps)`

Safe to deploy standalone: yes (no renames, removals of public contract, or constraints).

### Decision Log
- Remove the parameter rather than define `switchedOrgs`: switching no longer exists, so any definition would be dead code.
