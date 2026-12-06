# Plan: gate-template-exemption

Session `gate-template-exemption`. Home repo `app-vitals/agent`; also targets `app-vitals/shipwright`.
No spec file: scope came from a conversation about red PRs on the agent repo.

## Problem

The breaking-change gate (`scripts/check-breaking-change.ts`, required `gates` CI job) treats every
non-test file under `lib`, `runtime` and `admin/src` as a contract change. Files with no classifier
"keep the touch => pairing rule", so a prose-only edit to `runtime/workspace/*.template` demands two
downstream paired tasks and fails `gates`, then coverage and `CI`. Seven learn-dream docs PRs and one
feature PR went red this way. The loop's patch phase cannot fix it: it dispatches a CI-fix subagent that
makes no progress, then marks the PR blocked.

## Design

**Agent repo**
- `isIgnorableUnderExportDirs` (`scripts/check-breaking-change-exports.ts`) also returns true for
  `runtime/workspace/*.template` (BOOTSTRAP, IDENTITY, RUNTIME, SOUL, SPECIALTY, VOICE `.md.template`,
  `mise.toml.template`, `requirements.txt.template`). Unit tests cover them, and assert
  `runtime/Dockerfile`, `admin/src/brand-tokens.json` and `admin/src/theme-tokens.json` stay contract.
- Comments in both gate scripts stop listing templates as contract.
- `runtime/Dockerfile` (base-image contract) and the two token JSON files (exported subpaths) stay contract.
  A token-JSON classifier is out of scope.

**Shipwright repo (generic, no repo-specific strings in patch)**
- New repo-declared file `.shipwright/ci-escalations.json`: a list of `{check, logPattern, reason}`.
  Same family as `.shipwright/coverage.json`, `suppressions.yml`, `contract.json`.
- `patch` Step 6b.9, before the 6c dispatch: read the file from the base branch; when a failing job named
  `check` has a log matching `logPattern`, escalate via the escalation pattern with
  `ci_needs_human: {reason}`, post one PR comment, release the claim, skip 6c-6e and write no `ci:` ledger
  entry (an unblock at the same SHA must not stay settled). No file or no match keeps today's behavior.
- Schema doc plus content tests; fixture-based tests for match and no-match.

**Agent repo declaration**
- `.shipwright/ci-escalations.json` entry for the `gates` check with a pattern matching the breaking-change
  gate's "downstream task(s) missing" output. Depends on the shipwright task so it lands after support exists.

## Tasks

| Task | Repo | Depends on | Notes |
|---|---|---|---|
| gate-template-exemption-1.1 | app-vitals/agent | none | exempt templates from the gate |
| gate-template-exemption-2.1 | app-vitals/shipwright | none | generic ci-escalations support in patch |
| gate-template-exemption-1.2 | app-vitals/agent | 2.1 | declare the breaking-change entry |

```
[START]
  ├─ 1.1 exempt templates (agent)
  └─ 2.1 ci-escalations in patch (shipwright)
        └─ 1.2 declare gate entry (agent)
```

All three are Safe to deploy standalone: yes. They add behavior or loosen a check; nothing is renamed or removed.
No contract-pairing tasks: `scripts/` is not a contract path in the agent repo and shipwright has no
`.shipwright/contract.json`.

## Operational follow-up (not a queued task)

After 1.1 merges: re-run CI on #520, #521, #522 and #542, and unblock #523 and #532
(`POST /tasks/:id/unblock`). Done by the agent after merge, not by dev-task. #521 also needs its
`--watch` guidance fix, already pushed in 463e21c.

## Decision Log
- 1.1 not marked HITL: the code change is autonomous; the PR re-run and unblock are post-merge operations.
- Separate file instead of extending `contract.json`: that file has a fixed `{paths}` schema parsed by the gate.
