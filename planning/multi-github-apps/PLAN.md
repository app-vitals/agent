# Plan: multi-github-apps

Session `multi-github-apps` — repo `app-vitals/agent`. Lets one agent use several GitHub Apps, so teams can reach multiple orgs with private (non-public) apps. A private app can only be installed on its owning account, so one app cannot span orgs unless it is made public.

## Pass 1 — 2026-12-04 — no registered spec (planned from a verbal description)

### Design

**Business logic.** An agent has N apps. Runtime discovery runs per app and merges installations by owner; the lowest `priority` wins per owner and the loser is reported as `shadowed`. Per-owner token files (`gh-token.d/<owner>`) and `SHIPWRIGHT_GH_OWNER` routing are unchanged. GitHub Sync, selection switching, install-on-org and uninstall go through the app installed on the org; installing on a new org takes an explicit app.

**DB.** New `AgentGitHubApp` (agentId, appId, slug, clientId, encrypted key and secret, optional pinned installationId, priority; unique agentId+appId). A migration backfills one row per agent from its `GH_APP_*` env rows. Table becomes the only source in the end (1.11).

**APIs.** App CRUD (keys write-only, masked on read). The config bundle carries apps to the runtime. The installations snapshot gains an app dimension and a shadowed state. Additive until 1.11.

**Views/UX.** One GitHub card per agent, one section per app: installs, add-another-org link, Sync, install all/selected, uninstall, edit/remove, plus Create new app (manifest) and Add existing app (paste).

**Tests.** Unit for pure merge/routing/rendering, integration with real DB and recorded fixtures for crawler, provisioning and enterprise client (no `fetch` mocks), smoke via `app.request()` for routes and the card.

### Breaking Change Safety

Every `GH_APP_*` reader moves to the table: runtime (1.3), admin readers (1.5), installation ports/crawler/repo-refresh/installation-repos (1.6). Add (1.1-1.2, dual-read) → migrate (1.3-1.10) → remove (1.11). 1.11 also waits for 1.1 to be deployed, so the backfill has run. The backfill needs a live-data check of distinct agents with `GH_APP_ID`, including partial `GH_APP_*` sets.

### Decision Log

- Config: new DB table rather than a `GH_APPS` env var — Dan.
- Existing agents: backfill into the table and make it the only source — Dan.
- Same org on two apps: explicit `priority`, lowest wins, other shown as shadowed — Dan.
- Admin UX: create-new (manifest) and add-existing on one GitHub card with per-app controls — Dan.
- Sync routes through the app installed on each org; a new install asks which app — Dan.
- Kept the `1.1@deployed` edge on 1.11: confirmed `agent` tasks have `deployedAt`, so 1.11 keeps `1.1@deployed`.

### Tasks

| Task | Title | Layer | Depends on | Hrs | Cx | Model |
|---|---|---|---|---|---|---|
| 1.1 | feat: add AgentGitHubApp table, service and backfill | Database | — | 6 | 5 | opus |
| 1.2 | feat: admin CRUD API and config bundle | API | 1.1 | 5 | 4 | sonnet |
| 1.3 | feat: runtime per-app discovery and priority merge | Background | 1.2 | 6 | 5 | opus |
| 1.4 | feat: snapshot app dimension and shadowed state | API | 1.3 | 4 | 3 | sonnet |
| 1.5 | refactor: provisioning, agents-api, admin pages read the table | API | 1.2 | 6 | 4 | sonnet |
| 1.6 | refactor: N apps in installation ports, crawler, repo cache | API | 1.2 | 6 | 5 | opus |
| 1.7 | feat: route Sync through the app on each org | API | 1.6 | 6 | 4 | sonnet |
| 1.8 | feat: per-app install (all/selected) and uninstall | API | 1.6 | 5 | 4 | sonnet |
| 1.9 | feat: GitHub card with one section per app | Frontend | 1.4, 1.5, 1.7, 1.8 | 7 | 4 | sonnet |
| 1.10 | feat: create new app (manifest) or add existing | Frontend | 1.9 | 6 | 4 | sonnet |
| 1.11 | refactor: remove GH_APP_* env path and document | Shared | 1.3, 1.5, 1.10, 1.1@deployed | 4 | 3 | sonnet |

### Dependency Map

```
1.1 ─ 1.2 ─┬─ 1.3 ─ 1.4 ──────────┐
           ├─ 1.5 ────────────────┤
           └─ 1.6 ─┬─ 1.7 ───────┼─ 1.9 ─ 1.10 ─ 1.11
                   └─ 1.8 ───────┘      (1.11 also needs 1.3, 1.5, 1.1@deployed)
```

## Pass 2 — 2026-12-04 — no registered spec (downstream consumer pairing)

Task 1.2 (PR #450) changes contract paths (`admin/openapi.platform.json`, `lib/admin-types.ts`), so the breaking-change gate requires one planned task per downstream consumer, each depending on `multi-github-apps-1.2@released`. The release conductor's consumer lookup returns two repos; each task uses the bump branch the lookup names.

### Design

The 1.2 change is additive (new endpoints, optional bundle fields), so it is safe to deploy standalone. The consumer tasks are the "migrate" step: bump the pin to the release containing 1.2 and adapt to it. No removal follows, so no third step.

### Tasks

| Task | Title | Repo | Depends on | Complexity | Model |
|------|-------|------|------------|-----------|-------|
| 2.1 | chore: bump agent base tag for GitHub apps API | app-vitals/specialists | 1.2@released | 2 | haiku |
| 2.2 | chore: bump agent packages for GitHub apps API | app-vitals/shipwright | 1.2@released | 3 | sonnet |

### Dependency Map

```
1.2 ──@released──┬─ 2.1 (specialists, chore/agent-base-tag)
                 └─ 2.2 (shipwright, chore/platform-release)
```

### Decision Log

- `@released` gate kept: tasks in the dependency's repo (app-vitals/agent) reach `released` (148 with `releasedAt`).
- While 2.1/2.2 are open, the bump workflows in those repos defer behind them (open tasks on the bump branch); agent auto-bumps there pause until both complete.
- Safe to deploy standalone: yes for 1.2 (additive only).

## Pass 3 — 2026-12-05 — no registered spec (downstream consumer pairing for 1.4 and 1.8)

Tasks 1.4 (PR #460, installations snapshot) and 1.8 (PR #462, per-app install/uninstall) change contract paths, so the breaking-change gate requires a planned task per downstream consumer that depends on each task `@released`. The consumer lookup returns the same two repos and bump branches as Pass 2.

### Design

Both changes are additive, so each is safe to deploy standalone. As in Pass 2 the consumer tasks are the "migrate" step (bump the pin, adapt); no removal follows. One task per consumer repo depends on both 1.4 and 1.8: the gate checks, per PR, that some task in each consumer repo depends on that PR's task `@released`, and a single task with both edges satisfies both. This avoids two bumps competing for one bump branch.

### Tasks

| Task | Title | Repo | Depends on | Complexity | Model |
|------|-------|------|------------|-----------|-------|
| 3.1 | chore: bump agent base tag for GitHub installations snapshot and installer | app-vitals/specialists | 1.4@released, 1.8@released | 2 | haiku |
| 3.2 | chore: bump agent packages for GitHub installations snapshot and installer | app-vitals/shipwright | 1.4@released, 1.8@released | 3 | sonnet |

### Dependency Map

```
1.4 ──@released──┬─ 3.1 (specialists, chore/agent-base-tag)
1.8 ──@released──┤
                 └─ 3.2 (shipwright, chore/platform-release)
```

### Decision Log

- One consumer task per repo depending on both 1.4@released and 1.8@released, instead of four tasks: satisfies the gate for each PR and avoids bump-branch contention.
- `@released` gate kept: tasks in app-vitals/agent reach `released` (1.2 and 1.3 are released).
- While 3.1/3.2 are open, the bump workflows in those repos defer behind them.
- Safe to deploy standalone: yes for 1.4 and 1.8 (additive only).
- The breaking-change gate itself is too coarse (flags additive changes); follow-up planned separately, not part of this pass.

## Pass 4 — 2026-12-05 — no registered spec (downstream consumer pairing for 1.11)

Task 1.11 (PR #499, remove the GH_APP_* env path and document multiple apps) is blocked on the breaking-change gate. Reproduced locally against its merge base: the exported TypeScript classifier reports 25 real breaking findings (the generated admin types are excluded since bump-ownership-2.1, so these are not that false positive). They fall into three groups: removed exports (the legacy env patch and env-source helpers on the app service, `overlayGitHubAppEnv`), changed signatures (`createManagedAppsProvider`, `deriveAgentSetupSteps`, the agent detail page and add-another-org renderers) and changed dependency types (`AdminDeps`, `AdminUIDeps`, `GitHubAuthDeps` and two admin API deps types). The consumer lookup returns the same two repos and bump branches as Passes 2 and 3.

### Design

Breaking Change Safety: add -> migrate -> remove. The add (multi-app support, tasks 1.1 to 1.10) shipped and is released or deployed; 1.11 is the remove step. The migrate step is one consumer task per repo that depends on 1.11 `@released`: bump the pin, regenerate committed contract artefacts, adapt code, tests and docs that use the removed or changed exports. No task follows the removal.

Consumer impact found by searching the consumer checkouts: the shipwright admin composes `AdminDeps`/`AdminUIDeps` (coding agents API, verification checks, task-store fetchers), calls `renderAgentDetailPage` in a unit test with the old `githubApp` option, mentions `GH_APP_*` in `admin/openapi.json` and in `agent/scripts/cutover-validate.ts` usage text. The specialists repo has no references to the removed exports or the GH_APP_* variables in code, chart or image config; its task is the bump plus a check that nothing it deploys relies on the removed env path.

### Tasks

| Task | Title | Repo | Depends on | Complexity | Model |
|------|-------|------|------------|-----------|-------|
| 4.1 | chore: bump agent base tag for the removal of the GH_APP_* env path | app-vitals/specialists | 1.11@released | 2 | haiku |
| 4.2 | chore: bump agent packages and adapt to the removal of the GH_APP_* env path | app-vitals/shipwright | 1.11@released | 3 | sonnet |

### Dependency Map

```
1.11 ──@released──┬─ 4.1 (specialists, chore/agent-base-tag)
                  └─ 4.2 (shipwright, chore/platform-release)
```

### Decision Log

- One consumer task per repo, using the branches the consumer lookup returned.
- `@released` gate kept: tasks in app-vitals/agent reach `released` (1.2 and 1.3 are released).
- 1.11 is the "remove" step of add -> migrate -> remove; it stays blocked until these tasks exist and the gate sees them, then ships and releases, which unblocks 4.1 and 4.2.
- While 4.1/4.2 are open the bump workflows in those repos defer behind them, which is intended.
- Safe to deploy standalone: no for 1.11 (breaking), yes for 4.1/4.2.
