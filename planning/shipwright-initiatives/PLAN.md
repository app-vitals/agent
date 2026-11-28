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

## Pass 2 — 2026-11-28 — specs none (planned from initiative SWI-14)

### Input
No spec document. The description of initiative SWI-14 ("Admin: provisioning an agent with both Slack and GitHub only runs one flow") was the input. Home repo: `app-vitals/agent`.

### Design
**Approach.** The create handler stops trying to be a single-response orchestrator. It creates the agent, runs the synchronous connect steps inline, starts the first redirecting flow (Slack), and every callback hands off to a new state-derived setup page that resumes whatever is still outstanding.

**Root cause.** In `admin/src/admin-ui.ts` the create handler (~1870-1976) returns the Slack OAuth redirect (`if (connectSlack)`, ~1893) before the GitHub App branches (manual ~1924, auto ~1942) run, so only the PAT path (which runs before Slack) survives. The handler also duplicates the standalone `connect-slack` / `connect-github` routes. Each integration is its own mini state machine (own cookie, 5-minute TTL, callback, terminal pages), and the one existing chaining device (`ghConnectError` in the Slack provision-state cookie) is ad hoc. A cookie-only carry (rejected below) would deepen that pattern.

- **Setup page** — new `GET /admin/agents/:id/setup`. Works out outstanding steps from real connection state (the same env keys the agent page cards already use: `SLACK_APP_TOKEN`, `GH_APP_ID`, `GH_TOKEN`) and links to the existing standalone connect routes. Stateless and idempotent: re-running a step is safe and a lost cookie degrades to "not connected, click to connect".
- **Create handler** — opt-in stays on the create form. After creating the agent: PAT storage and the manual GitHub App (no browser hop) run inline *before* any redirect (today the manual App is skipped whenever Slack is selected). Then Slack, if selected, starts first (it is the only flow consuming a secret, the `xoxp` token). When the auto GitHub App is also selected, the signed Slack provision-state cookie carries only non-secret inputs: `githubOrg`, `ghAppPublic` and a `resumeGithub` flag (same mechanism as `ghConnectError`).
- **Slack hand-off** — the Slack callback (`/connect-slack/callback`, ~3813) and `/connect-slack/app-token` completion end at the setup page. Because the callback consumes the Slack cookie and the xapp-token form sits in between, the callback re-signs the resume data into a short-lived signed `setup_resume` cookie that the setup page reads and clears.
- **Auto-start** — when `resumeGithub` is present and GitHub is still not connected, the setup page auto-submits the existing manifest redirect (`renderGithubAppManifestRedirectPage`). Anything not carried renders as a checklist item.
- **GitHub hand-off** — the GitHub callback and `/connect-github/installed` end at the setup page. Depends on SWI-16.1 (PR #325), which changes the same callback's success path.
- **DB / APIs** — no schema changes, no new external endpoints.
- **Rejected** — (a) persisted provisioning queue: schema change plus a second state machine to keep in sync with real connection state; (b) cookie-only carry: fragile across a multi-step human flow with a 5-minute TTL; (c) GitHub first, then Slack: the `xoxp` token would have to survive the GitHub round trip.
- **Shares state machine with SWI-13 / SWI-15**; SWI-15 (optional Slack config token) touches the Slack create path and should rebase over 17.2 if it lands first.

### Tasks
| ID | Title | Deps | HITL |
|----|-------|------|------|
| SWI-17.1 | feat: add agent setup page listing outstanding Slack and GitHub steps | — | |
| SWI-17.2 | feat: run manual GitHub App inline and carry deferred GitHub step in Slack state on create | — | |
| SWI-17.3 | feat: hand Slack callbacks off to setup page and auto-start carried GitHub step | SWI-17.1, SWI-17.2 | |
| SWI-17.4 | feat: return GitHub callback and install pages to setup page | SWI-17.1, SWI-16.1 | |

### Dependency Map
```
[PRIOR TASKS IN SESSION]
  └─ SWI-16.1: feat: auto-install GitHub App on org after manifest creation [in_progress, PR #325]

[START]
  ├─ SWI-17.1: setup page (no deps)
  │     ├─ SWI-17.3: Slack hand-off + auto-start (needs 17.1, 17.2)
  │     └─ SWI-17.4: GitHub hand-off (needs 17.1, SWI-16.1)
  └─ SWI-17.2: create handler + cookie carry (no deps)
        └─ SWI-17.3
```

| Task | Depends on | Blocks | HITL |
|------|------------|--------|------|
| SWI-17.1 | — | 17.3, 17.4 | |
| SWI-17.2 | — | 17.3 | |
| SWI-17.3 | 17.1, 17.2 | — | |
| SWI-17.4 | 17.1, SWI-16.1 | — | |

### Breaking Change Safety
All four tasks are additive (a new route, new optional fields on the signed cookie, callbacks that redirect to a new page). Nothing is renamed or removed; no published `@app-vitals/agent-*` export changes shape except optional members. Safe to deploy standalone: yes, for each. Intermediate state is benign: until 17.3/17.4 land, callbacks keep their current terminal pages.

### Test strategy
- **Unit**: setup-step derivation (each connection-state combination), cookie sign/verify round trip for the new carried fields, create-handler branching (manual App runs before Slack redirect; auto App deferred when Slack selected).
- **Smoke** (`app.request()`, stubbed provisioning services): combined Slack + auto App, Slack + manual App, Slack + PAT, GitHub-only, Slack-only; expired/missing carry cookie degrades to the checklist.
- **Retired**: none outright. Existing create-handler combined-flow assertions (PAT-failure warning surfaced after Slack) stay and are extended; any assertion that the GitHub App branch is skipped when Slack is selected is replaced because that behavior is the bug.

### Decision Log
- Direction: create-then-setup-page with state-derived resume, not a persisted queue (confirmed by Dan).
- Opt-in stays on the create form; only redirecting flows after the first are deferred (confirmed by Dan).
- Order: Slack first, then GitHub (confirmed by Dan).
- Deferred GitHub inputs ride in a signed cookie field, non-secret only (confirmed by Dan).
- Setup page auto-starts the carried step, checklist for the rest (confirmed by Dan).
- SWI-17.4 depends on SWI-16.1; other tasks may start immediately (confirmed by Dan).
- Task IDs: SWI-17.x (next milestone after SWI-16 in this session).
