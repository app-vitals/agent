# Plan: github-install-selected

## Pass 1 — 2026-12-01 — no spec file (request from Slack thread)

### Problem
- Installing the agent App from the admin UI always lands on "All repositories" (`POST /github-enterprise/orgs/{org}/install` defaults `repositorySelection` to `all`; the Install button sends no selection).
- Sync's all -> selected switch (`github-sync.ts` `apply()`) fails on large orgs: GitHub returns HTTP 400 "You are only permitted to remove 100 repositories at a time" because everything outside the first 50 repos in the PATCH is an implicit removal.
- After a Sync, the installed/selected repo list in the UI did not update for ~10 min and a second Sync said "up to date": `apply()` never refreshes the cached agent snapshot the UI reads.
- The "Preview access" card (`GET /agents/:id/github-access`) runs the live resolver inside one HTTP request and does not work on large enterprises. Sync itself is already cache-backed.
- The System crons page 502s: `renderPage` (shipwright `admin/src/coding/admin-ui-system-crons.ts`, added in #5617) makes one `GET /cron-runs` per cron per in-scope repo on every load, regardless of enabled state.

### Design (by layer)
**APIs / UX (agent):** Install form gets a "Selected" picker (max 50 = `MAX_REPOSITORIES`), pre-filled from cached user access; the route passes `repositorySelection: "selected"` + `repositories` to `installOnOrg`. No GitHub call at render time: the picker reads the background cache.
**Business logic (agent):** Sync no longer switches an org from "all" to "selected". An org on "all" (read from the crawl cache; unknown is never "all") is skipped with a message telling the user to uninstall and reinstall with selected repos. The switch code (`selectionSwitches`, `setRepositorySelection`, `MAX_SELECTION_PATCH_REPOS`, `planSelectionSwitches` usage) is deleted with its tests. `apply()` refreshes the agent snapshot for orgs it changed.
**Removal (agent -> shipwright):** Remove the Preview access card, the `/github-access` route and the `githubAccessPreview` dependency on `AgentsApiDeps`. Keep the `GithubAccessPreviewFn` type (Sync's no-cache fallback and `installation-repos-service` use it). No shipwright code calls the endpoint; shipwright only has generated `openapi.json` and docs, updated after the release.
**System crons (shipwright):** New task-store endpoint returns the latest run per repo for a cron in one call; the page makes one call per cron and skips crons that are disabled and have never run. GitHub stays in the background.

### Breaking Change Safety
- Removing `/github-access` and the `githubAccessPreview` dep is a contract removal. Consumer scan: no code consumers in shipwright (grep of both repos); docs and generated `openapi.json` only. Task 3.2 updates them after the release gate (3.1).
- Everything else is additive or internal.

### Open items / not verified
- The System crons 502 cause is from code reading, not reproduced.
- The "up to date" mismatch after Sync is not explained; task 1.3 reproduces it first.
- Dan reinstalled the App by hand; whether anything is keyed on the old installation ID is unchecked (snapshots look keyed on account + app id).

### Decision Log
- Orgs on "all": Sync is disabled with a message (no in-app reinstall action) — Dan: uninstall and reinstall via the selected form.
- Switch code deleted in the same task — Dan.
- Preview access removed, `/github-access` removed — Dan, since nothing in shipwright uses it.
- Tasks 1.1, 1.2, 1.4 share one branch (same install/sync files).

### Tasks
| Task | Repo | Title | Depends on | Branch |
|------|------|-------|-----------|--------|
| github-install-selected-1.1 | app-vitals/agent | feat: add a Selected repo picker (max 50) to the org Install form | — | feat/github-install-selected-bundle |
| github-install-selected-1.2 | app-vitals/agent | feat: disable Sync for orgs on All repositories and delete the switch code | — | feat/github-install-selected-bundle |
| github-install-selected-1.3 | app-vitals/agent | fix: refresh the agent snapshot after Sync apply | — | fix/github-install-selected-snapshot-refresh |
| github-install-selected-1.4 | app-vitals/agent | refactor: remove the Preview access card and /github-access route | — | feat/github-install-selected-bundle |
| github-install-selected-2.1 | app-vitals/shipwright | feat: add a task-store endpoint for the latest cron run per repo | — | feat/cron-runs-latest-per-repo |
| github-install-selected-2.2 | app-vitals/shipwright | fix: load System crons run history with one call per cron | 2.1 | fix/system-crons-history-one-call |
| github-install-selected-3.1 | app-vitals/shipwright | chore: wait for @app-vitals/agent release containing 1.4 in shipwright | 1.4 | chore/github-install-selected-release-gate |
| github-install-selected-3.2 | app-vitals/shipwright | docs: regenerate openapi and docs for the removed /github-access endpoint | 3.1 | docs/github-access-removed |

### Dependency Map
```
[START]
  ├─ 1.1, 1.2, 1.4  (bundle, one PR)
  │     └─ 3.1 (release gate, needs 1.4) └─ 3.2
  ├─ 1.3
  └─ 2.1 └─ 2.2
```
