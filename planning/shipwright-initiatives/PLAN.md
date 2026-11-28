# Plan: shipwright-initiatives

## Pass 1 — 2026-11-28 — specs none (planned from initiative SWI-13)

### Input
No spec document. The description of initiative SWI-13 ("Admin: GitHub App creation should auto-install when enterprise is configured") was the input. Home repo: `app-vitals/agent`.

### Design
**Approach.** After the GitHub App manifest exchange succeeds, the admin callback installs the App on the org automatically via the existing enterprise install API, falling back to the manual install page on any failure.

- **Business logic / routes** — `GET /admin/agents/:id/connect-github/callback` (`admin/src/admin-ui.ts`, ~4068) currently always renders `renderGithubAppInstallPage` after `githubProvisioningService.completeConnect`. When the viewer is an admin and `githubAppsState(c) === "both"` (installer + lookup apps configured), call `POST /github-enterprise/orgs/{org}/install` with `{agentId}` through the existing `callApi(c, githubEnterpriseApi, ...)` seam (the same call the "Install on org" route makes, ~2175). `{org}` is the `githubOrg` already in the signed provision-state cookie; `completeConnect` must expose it on its success result.
- **Fallback** — non-admin viewer, enterprise not (fully) configured, or a failed/null install response: render the existing manual install page, with a one-line warning when auto-install was attempted and failed. Behaviour is unchanged when enterprise is not configured.
- **Success** — render the existing installed-success page (`renderGithubAppInstalledPage`), honouring `created: false` (already installed).
- **Views / API / DB** — no schema changes, no new endpoints. Page renderers get an optional warning string.
- **Out of scope** — SWI-14 (Slack + GitHub sequencing in the create handler) shares the create/callback state machine but is planned separately.

### Tasks
| ID | Title | Deps | HITL |
|----|-------|------|------|
| SWI-16.1 | feat: auto-install GitHub App on org after manifest creation | — | |

### Dependency Map
```
[START]
  └─ SWI-16.1: feat: auto-install GitHub App on org after manifest creation (no deps)
```

### Breaking Change Safety
SWI-16.1 — additive only (new success-result field, new optional render arg). Safe to deploy standalone: yes.

### Test strategy
Unit: callback paths (admin+both → install called; install failure → fallback+warning; non-admin / not configured → unchanged). Smoke: callback via `app.request()` with a stubbed enterprise API. No existing tests retired.

### Decision Log
- Scope: SWI-13 only; SWI-14 planned separately (confirmed by Dan).
- Install target org: the org from the provision-state cookie.
- Task ID: SWI-16.1 (next milestone after SWI-15 in this session).
