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
