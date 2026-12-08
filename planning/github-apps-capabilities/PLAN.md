# Plan: github-apps-capabilities

Session `github-apps-capabilities` — home repo `app-vitals/agent`, plus one task in `app-vitals/shipwright`. Makes it explicit which GitHub features are always available, which need the lookup App, and which need the installer App, in the code, the docs and the UI. Fixes the agent page hiding the GitHub Apps card on deployments whose Apps are per-account.

## Pass 1 — 2026-12-07 — no registered spec (planned from a verbal description)

### Problem

After `multi-github-apps` shipped, an admin on a multi-account deployment sees only the connect buttons on the Access tab's GitHub card: no Sync card, no Apps card (Create new App / Add existing App). Causes:

- `githubAppsState()` in `admin/src/admin-ui.ts` asks `GET /github-enterprise/apps` with no `accountId`. That route lists exactly one scope (`appService.list`, no fallback), the deployment-wide pair. With more than one account the deployment-wide pair cannot be saved, so Apps are per-account and the state resolves to `undefined`. The API side (Sync, installation repos) already resolves per account through `githubAppsStateProbe`, which uses the fallback-aware `appService.get`. Only the page is wrong.
- `undefined` stands for five different situations (not an admin, seam unwired, status call failed, nothing configured, installer-only) and the page treats all as "show nothing".
- The per-App card is gated by `showGithubIdentity`, a flag written for the GitHub username row (needs the lookup App). Adding an App needs neither admin-level App.
- GitHub setup is split across three tabs with no map: General (shipwright's "GitHub Installations" card, owner/state/error, no App column), Access (the GitHub card), Configuration (repos).

### Design

**Capability model (business logic).** New `admin/src/github-apps-capabilities.ts`: a single table of capabilities, each `{id, label, requires: "always" | "lookup" | "lookup+installer"}`, plus `resolveGithubCapabilities(state)` returning each capability as `available` or `disabled` with the existing reason string (`LOOKUP_ONLY_REASON` / `LOOKUP_MISSING_REASON`). `GithubAppsState` stays as is (additive). Initial table:

| Requires | Capabilities |
|---|---|
| always | per-agent Apps list, create new App (manifest), add existing App (paste), edit/remove App, add-another-org link, connect buttons (PAT, existing App), per-App installations from the agent snapshot |
| lookup | repo crawl/cache, system-crons repo picker, GitHub username access preview, repo-removal blocking check |
| lookup+installer | installation repos list, Sync, install on org, uninstall from org (Enterprise Cloud) |

**State resolution (APIs).** The page asks the same `githubAppsStateProbe` the API uses, with the agent's `accountId`, through a new optional dep on the admin UI. Never `undefined` for an admin: the result is `both`, `lookup_only` or `lookup_missing`. Non-admins keep management controls hidden by the existing `canManage`/`isAdmin` rules.

**Views/UX.** The Access tab's GitHub card is the single home: connect actions, Apps list with per-App installations (shadowed state, last error), add forms and "Add another org" always render; Sync, the GitHub username row and repo-removal check render present-but-disabled with the reason when their App is missing; a link to Configuration's repo list. The General tab's "GitHub Installations" card (shipwright coding extension) becomes a one-line summary (App count, installation count, stale flag) linking to the Access tab. Configuration keeps the repo list. Decision: summary rather than removal, because General is where people look first and the stale warning still surfaces there.

**Docs.** `docs/github-enterprise-apps.md` carries the capability table and a placement map (General / Access / Configuration). A content test fails when a capability id in the table is missing from the doc.

**Tests.** Unit for the pure table and resolver; smoke via `app.request()` for the agent page across all three states and the regression case (multi-account deployment, account-scoped lookup App, nothing deployment-wide, admin viewing an agent); shipwright unit and smoke for the summary card. No `fetch` or `mock.module` mocks.

### Breaking Change Safety

Additive: new module, new optional UI dep, new copy. `GithubAppsState`, `GithubAppsStateFn` and the reason strings are unchanged. The page's `githubAppsState` option stays optional, and shipwright does not set it (grep clean). The General-tab card is replaced in the same shipwright task that bumps the package, so no consumer sees a half state.

### Decision Log

- General-tab installations card: collapsed to a summary linking to Access, not removed — Dan.
- Resolve the page state with the existing per-account probe rather than adding `accountId` to the status route, because the status route lists one exact scope with no fallback — verified in code.
- Add-an-App forms are always available; they need no admin-level App — Dan.
- Disabled-with-reason, not hidden, for features whose App is missing — Dan.

### Tasks

| Task | Repo | Title | Depends on | Cx / model |
|---|---|---|---|---|
| github-apps-capabilities-1.1 | agent | feat: add GitHub capability table and per-account resolver | — | 4 / sonnet |
| github-apps-capabilities-1.2 | agent | fix: resolve GitHub Apps state per agent account on the agent page | 1.1 | 4 / sonnet |
| github-apps-capabilities-1.3 | agent | feat: drive the Access-tab GitHub card from the capability table | 1.2 | 4 / sonnet |
| github-apps-capabilities-1.4 | agent | refactor: read API refusal reasons from the capability table | 1.1 | 3 / sonnet |
| github-apps-capabilities-1.5 | agent | docs: document capabilities and GitHub card placement | 1.3, 1.4 | 3 / sonnet |
| github-apps-capabilities-2.1 | shipwright | feat: collapse the GitHub Installations card to a summary linking to Access | 1.5@released | 3 / sonnet |

```
[START]
  └─ 1.1 capability table + resolver
        ├─ 1.2 per-account state on the page
        │     └─ 1.3 Access card from capabilities ─┐
        └─ 1.4 API reasons from the table ──────────┴─ 1.5 docs
                                                          └─ 2.1 (shipwright, needs 1.5 released)
```
