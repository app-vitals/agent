# Plan: gsync-access-keys

Repo: app-vitals/agent. Follow-up to `gsync-deployment-fix` and `gsync-followups`.
GFU-1.1 (the cache round-trip test, PR #294) is already released, so this adds a new task rather than editing it.

## Finding (confirmed from code)

The GitHub cache has two kinds of rows with different owners, and the readers did not follow that for access rows.

| Row type | Written under | Read under | Status |
|---|---|---|---|
| Lookup snapshots | the lookup App's resolved scope | `lookupAccountKeys(accountId)` (own account + `deployment`) | fixed in GSF-1.1 / GSF-4.1 |
| Agent-installation snapshots | the agent's own scope (`agent.accountId \|\| deployment`) | the same | consistent |
| Per-user access rows | the lookup App's resolved scope (`target.key.accountId`, `github-repo-refresher.ts:505`, `:618`) | the agent's own scope only (`github-sync.ts:758`, `installation-repos-service.ts:320`) | **mismatch** |

`appService.get` falls back from the account's own App to the deployment-wide App. So an agent that belongs to an account and relies on a deployment-wide lookup App has its access rows written under `deployment` and read under its account id. The readers find no rows, every repo looks like it lacks an `ok` access row, and the org shows "access data is incomplete" (and the installation list shows no access hints).

Not affected: agents with no account (deployment-wide Apps on both sides) and agents whose own account has its own lookup App.

## Design

Add one helper next to `lookupAccountKeys` in `admin/src/github-agent-installation-crawler.ts`. It reads access rows under each key in `lookupAccountKeys(agent.accountId)` and merges them. When both keys hold a row for the same repo and user, the agent's own account row wins. Both readers call it.

Read-side only. No signature, export or schema changes. `getAccessRows` keeps its single-key shape; the helper calls it once per key. Shipwright has no consumers of these ports (grepped `repos/shipwright`).

## Sibling-site scan

Changed by this plan:
- `admin/src/github-sync.ts` (cached access read, ~line 758)
- `admin/src/installation-repos-service.ts` (access hints, ~line 320)

Checked, fine:
- Agent-installation snapshot reads (`listAgentSnapshots` in `github-sync.ts` and `installation-repos-service.ts`): written under the agent's own scope by the crawler and discovery, read the same way.
- Access writers (`github-access-backfill.ts`, `github-repo-refresher.ts`, `github-repo-cache.ts` `upsertAccess`): write under the target key by design.
- Lookup snapshot reads (`github-installation-wiring.ts`, `github-enterprise-api.ts`): already use `lookupAccountKeys`.
- `GitHubRepoCacheService.findMissingOrExpiredAccess`: no callers outside the cache.
- Access preview (`createGithubAccessPreview`): probes GitHub live, does not read cached access rows.

Out of scope: the known `deployment` key collision with a real account literally named "deployment".

## Tasks

| ID | Title | Branch | Model | Hours | Depends on |
|---|---|---|---|---|---|
| GFU-3.1 | fix: read GitHub access rows under the lookup App's scope key | `fix/gfu-3-1-access-row-keys` | sonnet | 3 | none |

GFU-3.1 acceptance criteria:
- Both readers use the shared helper; the single-key read is gone from both.
- Extend `github-cache-roundtrip.integration.test.ts` with a third scenario: an account-scoped agent and a deployment-wide lookup App. It asserts Sync's preview is complete and the installation list carries access hints.
- That scenario fails before the fix; the PR shows the revert check.
- Unit test for the merge: own-account row wins over a `deployment` row; a `deployment` row is used when there is no own row.
- No existing tests are retired (the new scenario adds coverage the stubbed unit tests lacked).

Safe to deploy standalone: yes (read-side, additive). Not HITL.
