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

## Pass 3 — 2026-11-28 — specs none (planned from initiative SWI-15)

### Input
No spec document. The description of initiative SWI-15 ("Admin: make Slack app config token clearly optional when stored/refresh configured") was the input, refined with Dan in chat. Home repo: `app-vitals/agent`.

### Design
**Approach.** Make the Slack app configuration token read as an optional *override* whenever a stored token exists, and make it *required* again when a stored token cannot manage the app (the app lives in a different Slack workspace). All in `app-vitals/agent` `admin/`.

**What the code does today (verified).**
- A stored token and "refresh configured" are the same thing: `hasStoredSlackConfigToken()` (`slack-config-token.ts`) is true when a `SlackConfigToken` row exists (refresh token + cached access token that rotates on use). The page opts already carry it as `slackConfigTokenStored`.
- A pasted token always wins (`withSlackConfigToken`, `startConnect`): used as-is, never stored, no stored-token fallback. Slack creates the app in the token's workspace, so a pasted token can target a different workspace than the stored one, with no check.
- Copy gaps still open in `admin/src/admin-ui-pages.ts`: the create form label and placeholder (~818) are unconditional, the "Have these ready" checklist (~624) lists the token unconditionally, and the Sync Manifest input placeholder (~2304) is unconditional (its `required` and help text are already conditional; Connect-later is already conditional).
- Later operations (Sync Manifest `admin-ui.ts` ~3802, agent deletion `agent-deletion.ts` ~292) resolve a token with the same rule, ignoring the workspace the app was created in. An app created with an override from workspace B cannot be synced or deleted with the stored workspace-A token.
- The stored row's team id is reliable: the only write path (`/save` in `admin-ui-slack-config-token.ts`) rotates first and saves `rotated.teamId`; `rotateConfigToken` throws if Slack omits `team_id`.
- The agent's team id is not recorded anywhere. `exchangeOAuthCode` returns only `{ botToken }` and `authTest` returns only `{ userId }`. Slack's `auth.test` also returns `team_id`, and `completeConnect` already calls it right after the exchange.

**Changes.**
- **A (copy)** — one shared copy helper (label, placeholder, help text) keyed on `slackConfigTokenStored`. Stored: label "Slack App Configuration Token (override, optional)", placeholder `xoxe.xoxp-... (optional override)`, help "Leave blank to use the stored token. Paste one only to create the app in a different workspace."; checklist drops the Slack token item. Not stored: unchanged. Applied to the create form, checklist, Sync Manifest and Connect-later.
- **B (record workspace)** — widen `authTest` to return `teamId`; persist it in `completeConnect` in the same `updateFields` call as `slackId`, so a reinstall into another workspace is also captured. New nullable `Agent.slackTeamId` (additive migration). Fail soft: missing `team_id` leaves it null.
- **C (enforce)** — a new helper returns the *resolved* stored row's `slackTeamId` (the account row, else the deployment default; `hasStoredSlackConfigToken` only returns a boolean). Two enforcement sites, because the code shows they differ:
  - **Sync Manifest** (`admin-ui.ts` `sync-manifest` route, `slackProvisioningService.syncManifest`) compares `agent.slackTeamId` with the resolved row's team id. On mismatch the token field is required, the copy says why, and the route returns a clear error instead of an opaque Slack error.
  - **Agent deletion** (`agent-deletion.ts` Step 5): the admin UI delete route passes no token at all (only `DELETE /agents/:id` accepts `xoxpToken`), and a failed `slack-app` step blocks deleting the Agent row, so a mismatch would trap the agent. On mismatch with no pasted token, take the existing manual-step path (checklist entry: "app is in a different workspace; delete it at api.slack.com/apps or retry with a token") instead of attempting the stored token. With a pasted token the delete proceeds as today.
  - **Connect / reconnect is not an enforcement site**: `connect-slack` creates a new app each time, so any valid token works and the override framing from A applies.
  - A null `slackTeamId` (legacy agent or fail-soft) or null stored team id keeps today's behavior; a match keeps the token optional.
- **Out of scope** — no change to token storage/rotation; no backfill of `slackTeamId` for existing agents (they fill in on next reconnect).

### Tasks
| ID | Title | Deps | HITL |
|----|-------|------|------|
| SWI-18.1 | feat: present Slack config token as optional override when one is stored | — | |
| SWI-18.2 | feat: record the Slack workspace id on the agent at connect | — | |
| SWI-18.3 | feat: require the Slack config token when the app's workspace differs from the stored one | SWI-18.1, SWI-18.2 | |

### Dependency Map
```
[PRIOR TASKS IN SESSION]  SWI-16.1, SWI-17.x all released

[START]
  ├─ SWI-18.1: override copy (no deps)
  │     └─ SWI-18.3: enforce on workspace mismatch (needs 18.1, 18.2)
  └─ SWI-18.2: record Agent.slackTeamId (no deps)
        └─ SWI-18.3
```

| Task | Depends on | Blocks | HITL |
|------|------------|--------|------|
| SWI-18.1 | — | 18.3 | |
| SWI-18.2 | — | 18.3 | |
| SWI-18.3 | 18.1, 18.2 | — | |

### Breaking Change Safety
- 18.1: copy only. Safe to deploy standalone: yes.
- 18.2: additive (nullable column, widened client return type; `authTest` callers ignore the new field). Safe to deploy standalone: yes. This is a nullable add, not a constraint addition, so no backfill is required.
- 18.3: adds a stricter requirement (Sync) and a manual-step downgrade (delete) only when `slackTeamId` is set and differs from the stored row's; null keeps current behavior. Safe to deploy standalone: yes.

### Test strategy
- **Unit**: copy helper (stored vs not stored, each of the three surfaces); `authTest` parse including missing `team_id`; workspace-compare helper (match, mismatch, either side null).
- **Integration**: `completeConnect` persists `slackTeamId` (real DB); `deleteAgentFully` with matching and mismatched team ids (mismatch + no pasted token → manual step and the Agent row is still deleted; pasted token → app deleted).
- **Smoke** (`app.request()`): Sync Manifest rejects with the explanatory message on mismatch without a pasted token and succeeds with one; UI delete on mismatch completes with the manual-step checklist.
- **Retired**: none outright; existing optional-token assertions are updated to the override wording.

### Assumptions to confirm during execution
- Slack returns `team_id` from `auth.test` with a bot token (documented; not exercised against live Slack here). 18.2 fails soft if absent.

### Decision Log
- Pasted token is an override that can target another workspace, not merely optional (raised by Dan).
- Follow-up enforcement belongs in this session because a mismatched app requires the token (decided by Dan).
- Agent team id comes from `auth.test` at connect; stored token team id from `rotateConfigToken` (already persisted).
- Legacy agents with null `slackTeamId` keep today's behavior; no backfill.
- Sanity check against code shipped in SWI-16/17 (Dan): the setup page and callbacks do not touch the token; UI delete has no token field, so delete degrades to the manual-step path rather than 422; connect/reconnect creates a new app so it is not an enforcement site (corrected 18.3 scope).
- Task IDs: SWI-18.x (next milestone after SWI-17 in this session).
