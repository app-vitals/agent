# Plan: config-ux

Home repo: `app-vitals/agent` · Also targets: `app-vitals/shipwright` · Roadmap: `ROADMAP.md` · Spec: `PRODUCT-SPEC.md` (spec 1)

## Pass 1 — 2026-12-15 — specs 1

### Design

**Approach.** Split the single agent-management predicate `scopeCanManageAgent` (`admin/src/caller-scope.ts`: platform admin or owner of the agent's account) into two named checks. **Configure** (platform admin, owner of the agent's account, or member of the agent) gates every agent-settings path. **Administer** (platform admin or owner of the agent's account, today's behavior) gates agent creation and deletion. The old export stays as an alias until the shipwright consumer migrates.

**Callers (all in the agent repo unless noted).**
- Session API middleware `isSessionRouteAllowed` (`api-auth.ts`): after the existing read/ask allowance, any other route on an agent is allowed for the configure tier, except `DELETE /agents/{id}`, which stays on administer. `POST /agents` already resolves the caller's account through `canCreateAgent` (admin or owner) and does not change.
- MCP write guard `assertCanManageMcp` (`agents-api.ts`): configure.
- Field-level guards in `PATCH /agents/{id}` keep `isAdmin` for `accountId`, `specialty`, `selfHosted`, `podServiceAccountName` and `githubUsername`. Only the `imageId` guard opens, to platform admins and session callers who passed the middleware (the configure tier). The existing check that the image belongs to the agent's effective account (422 otherwise) is kept.
- Admin UI: `assertCanManageAgent` (`admin-ui.ts:2113`, ~43 call sites share one function body) switches to configure. A new `assertCanAdministerAgent` backs the delete handler. `renderAgentDetailPage` keeps `canManage` for the cards members now see and gains `canAdminister` for the Danger Zone. The MCP card (`admin-ui-mcp-servers.ts`) renders its forms when `canManage` is true.
- Agent image card: it is shown only to platform admins today and lists images through `/accounts/{id}/images`, whose auth (`createAdminAuthFactory`) admits only admin credentials. Rather than widening those account routes (phase 2 owns account-level CRUD), add a read-only `GET /agents/{id}/images` that returns the agent's account images (id, registry host, repository, tag, digest state, platform base version; never credentials). It follows the generic agent read rule (anyone with access to the agent). The card and `POST /admin/agents/:id/image` use it and the configure check.
- Shipwright (`admin/src/coding/admin-ui-coding.ts`): its local copy of `assertCanManageAgent` (phase-methodology UI routes) switches to the configure check. The phase-methodology API routes already sit behind the platform middleware, so they follow task 1.2.

**Fail closed.** Configure returns false when the caller's role is unknown (no membership dependency wired), the agent has no account, or the agent is unknown. For an owner the scope's `agentIds` already holds the account's agents; for a member it holds only their agent memberships (the scope resolver includes account agents only for owners or when no role resolver exists).

**Layers/tests.** Per the spec's Testing Strategy: unit for the predicates and page rendering (`admin-ui-pages`), integration for the `PATCH imageId` rules, smoke for the session-middleware allow/deny matrix, the images list route and UI POSTs, e2e (existing real specs) for member, owner and admin journeys.

**Assumptions to flag.**
- Members inherit every field owners can set through `PATCH /agents/{id}` today. That includes `trialExpiresAt`, which is settable over the API with no admin guard (no UI field). Parity is kept; no change in this phase.
- `scopeCanManageAgent` stays exported as a deprecated alias of the administer check so the published package contract only gains exports. Removing it is a later contract task (not in this pass).

### Breaking Change Safety

- Every agent-repo change is additive or widens access (new exports, a new read route, members allowed on routes they were denied). `expected-surface.ts` is updated for the new exports. The `scopeCanManageAgent` export is kept unchanged, so the shipwright package consumer keeps working until task 1.7 migrates it.
- Consumers found: `scopeCanManageAgent` is imported by `admin-ui.ts`, `api-auth.ts`, `agents-api.ts`, `entrypoints/auth.ts`, `entrypoints/expected-surface.ts` (agent) and `admin-ui-coding.ts` (shipwright, via the package). No rename or removal in this pass.
- Task 1.7 needs the released agent package carrying the new export and middleware; it is gated with a `@released` edge (agent-repo tasks reach `releasedAt`; verified in the task store).

### Tasks

| Task | Repo | Depends on | Complexity |
|---|---|---|---|
| config-ux-1.1 | agent | — | 3 (sonnet) |
| config-ux-1.2 | agent | 1.1 | 4 (sonnet) |
| config-ux-1.3 | agent | 1.2 | 4 (sonnet) |
| config-ux-1.4 | agent | 1.2 | 4 (sonnet) |
| config-ux-1.5 | agent | 1.3, 1.4 | 3 (sonnet) |
| config-ux-1.6 | agent | 1.5 | 3 (sonnet) |
| config-ux-1.7 | shipwright | 1.2@released | 2 (haiku) |
| config-ux-1.8 | agent | 1.5 | 1 (haiku) |

### Dependency Map

```
[START]
  └─ config-ux-1.1: configure/administer permission checks (no deps)
        └─ config-ux-1.2: members on agent management API routes (needs 1.1)
              ├─ config-ux-1.3: image id + account image list API (needs 1.2)
              ├─ config-ux-1.4: member management controls in admin UI (needs 1.2)
              │     └─ config-ux-1.5: image picker in admin UI (needs 1.3, 1.4)
              │           ├─ config-ux-1.6: e2e coverage (needs 1.5)
              │           └─ config-ux-1.8: docs (needs 1.5)
              └─ config-ux-1.7 (shipwright): coding extension methodology editing (needs 1.2@released)
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| config-ux-1.1 | — | 1.2 | |
| config-ux-1.2 | 1.1 | 1.3, 1.4, 1.7 | |
| config-ux-1.3 | 1.2 | 1.5 | |
| config-ux-1.4 | 1.2 | 1.5 | |
| config-ux-1.5 | 1.3, 1.4 | 1.6, 1.8 | |
| config-ux-1.6 | 1.5 | — | |
| config-ux-1.7 | 1.2@released | — | |
| config-ux-1.8 | 1.5 | — | |

Safe to deploy standalone: yes for every task given the ordering above (additive exports and widened access; nothing removed or renamed).

Not carried: none. Every Success Criteria statement and every Priorities & Sequence item in the spec maps to a task (members configure through UI/API: 1.2, 1.4; non-member and delete/create denials: 1.2, 1.4, 1.6; image rules: 1.3, 1.5; owner/admin unchanged: regression criteria in 1.1-1.6; one documented predicate pair: 1.1, 1.4; shipwright after release: 1.7 edge; docs last: 1.8).

HITL scan: no tasks require human steps.

## Pass 2 — 2026-12-15 — specs 2

Spec: `SPEC-0002.md` (spec 2). Builds on pass 1, which is shipped (agent members configure their agents through the configure and administer checks).

### Design

**Approach.** Add one account-level check, `scopeCanConfigureAccount(scope, accountId)` (platform admin, or owner of that account; fails closed on an unknown role or account), and an owner-aware API auth middleware so owners can reach the per-account routes that today sit behind admin-only auth. Then flip each page and API from `requireAdmin` to that check, one feature per task. This mirrors the Templates and Slack config token pages, which already resolve an actor (admin or owner of one account) and confine owners to their own account.

**Shared pieces (task 2.1).**
- `scopeCanConfigureAccount` in `caller-scope.ts`, exported and listed in `entrypoints/expected-surface.ts`.
- An account-actor resolver for the pages: `{kind: "admin"}` or `{kind: "owner", accountId}`, derived from the caller scope (role must be owner) and shared by the page modules. Owners always get their own account; an explicit `accountId`, `account` query or navbar cookie naming another account is rejected (403), and an empty value ("all accounts") is not honored for owners. Platform admins keep today's account selection.
- `createAccountScopedAuthFactory` next to `createAdminAuthFactory` in `api-auth.ts`: admin keys and sessions behave exactly as before; a browser-session caller (no Authorization header) who is the owner of an account is admitted and the middleware records which account they own; bearer API keys and agent tokens that are not admin stay denied. Handlers call a small `requireAccountConfigure(c, accountId)` (admin, or the recorded owned account equals the account in the path/query) in place of `requireAdmin`.

**Per feature (tasks 2.2 to 2.5).** Each task flips its API routes (path or query account must equal the owner's account), its page (account resolution via the actor, `requireAdmin` middleware replaced), and its sidebar item (`adminOnly` to `ownerOnly`, flipped in the same task so the nav never links to a page that 403s).
- 2.2 registries and images: `account-images-api.ts` (create/delete registry, credential update, register/delete/re-resolve image, plus the list and get routes), `admin-ui-images.ts`. Credentials stay write-only.
- 2.3 allowed services: `account-allowed-services-api.ts` (two path-scoped middlewares), `admin-ui-allowed-services.ts` (`resolveAccount`).
- 2.4 GitHub Enterprise apps: `github-enterprise-api.ts` (account is the `accountId` query parameter; owners default to their own account when it is omitted and cannot name another), `admin-ui-github-enterprise.ts`. Owners can configure only the account's own apps; the deployment-wide fallback app (no account) is never shown or editable to them. Private keys are never returned.
- 2.5 audit events: the page already reads `deps.reader` directly with an `accountId` filter; for owners the filter is forced to their account (ignoring `account` and `accountId`, including the empty "all accounts" value) and only events carrying that account id are returned. `GET /audit-events` accepts an owner session with the same forced filter. Read-only, no new write path.

**Agents list and Services card (task 2.6).** `renderAgentsPage` gets the viewer's create permission and limit state: platform admins always see "+ New agent"; owners see it only while the account's agent count is below `maxAgents`; members never. At the limit (count >= `maxAgents`, including 0) the button is hidden and the "This account has reached its agent limit." notice shows (today it shows only for a limit of zero, with a disabled button). On the agent Services card the "Add to allowlist" action is replaced by "Ask an account owner or admin to approve this image" for viewers who cannot configure the account. The create route's own quota check (`checkAccountQuota`) is unchanged.

**Members.** Members are confined to their own account everywhere these changes touch, and get 403 on all four pages and APIs and on audit events. The route-auth sweep gains a "member of account A against account B" row.

**Audit attribution.** Owner mutations flow through the existing audit context as `session` actors (the audit event model already has that actor kind); each feature task asserts the mutation is attributed to the owner's email.

**Shipwright (task 2.8).** The sidebar item flags change which items an owner sees, so shipwright's composed-surface fixtures and the access specs that list sidebar labels are updated once the agent changes are released.

**Layers/tests.** Per the spec's Testing Strategy: unit for the account check, auth middleware and actor resolver; integration with a real database for per-account scoping and audit attribution; smoke for per-page and per-route allow/deny matrices (admin, owner, other-account owner, member) including that credential and key fields never appear; e2e through the existing real specs.

**Assumptions to flag.**
- Owners can self-approve images and registry pull credentials for their own account and manage their own GitHub Enterprise app keys (the product decision for this phase). All credentials and keys remain write-only.
- API access for owners is limited to browser sessions; scripts using bearer keys still need an admin key.
- Audit events shown to owners include the actor emails already recorded on their account's events.

### Breaking Change Safety

- Everything is additive or widens access: new exports, new middleware, owners admitted to routes they were denied. No route, field or export is removed or renamed. Existing admin behavior is unchanged.
- A sidebar item is flipped to owner-visible in the same task that opens its page and API, so there is no state where an owner sees a link that returns 403.
- Consumers of the changed nav flags: shipwright's composed-surface fixtures and e2e label lists (task 2.8), updated after the agent release.

### Tasks

| Task | Repo | Depends on | Complexity |
|---|---|---|---|
| config-ux-2.1 | agent | — | 4 (sonnet) |
| config-ux-2.2 | agent | 2.1 | 4 (sonnet) |
| config-ux-2.3 | agent | 2.1 | 3 (sonnet) |
| config-ux-2.4 | agent | 2.1 | 4 (sonnet) |
| config-ux-2.5 | agent | 2.1 | 3 (sonnet) |
| config-ux-2.6 | agent | 2.1, 2.3, 3.1 | 3 (sonnet) |
| config-ux-2.7 | agent | 2.2, 2.3, 2.4, 2.5, 2.6 | 3 (sonnet) |
| config-ux-2.8 | shipwright | 2.2@released, 2.3@released, 2.4@released, 2.5@released | 2 (haiku) |
| config-ux-2.9 | agent | 2.2, 2.3, 2.4, 2.5, 2.6 | 1 (haiku) |

### Dependency Map

```
[START]
  └─ config-ux-2.1: account configure check, actor resolver, owner-aware API auth (no deps)
        ├─ config-ux-2.2: owners manage registries and images (needs 2.1)
        ├─ config-ux-2.3: owners manage allowed services (needs 2.1)
        │     └─ config-ux-2.6: "+ New agent" below limit, allowlist message (needs 2.1, 2.3, 3.1)
        ├─ config-ux-2.4: owners manage GitHub Enterprise apps (needs 2.1)
        └─ config-ux-2.5: owners read audit events (needs 2.1)
  config-ux-2.7: e2e and route-auth coverage (needs 2.2, 2.3, 2.4, 2.5, 2.6)
  config-ux-2.9: docs (needs 2.2, 2.3, 2.4, 2.5, 2.6)
  config-ux-2.8 (shipwright): composed surface and access specs (needs 2.2, 2.3, 2.4, 2.5 released)
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| config-ux-2.1 | — | 2.2, 2.3, 2.4, 2.5, 2.6 | |
| config-ux-2.2 | 2.1 | 2.7, 2.8, 2.9 | |
| config-ux-2.3 | 2.1 | 2.6, 2.7, 2.8, 2.9 | |
| config-ux-2.4 | 2.1 | 2.7, 2.8, 2.9 | |
| config-ux-2.5 | 2.1 | 2.7, 2.8, 2.9 | |
| config-ux-2.6 | 2.1, 2.3, 3.1 | 2.7, 2.9 | |
| config-ux-2.7 | 2.2-2.6 | — | |
| config-ux-2.8 | 2.2-2.5 released | — | |
| config-ux-2.9 | 2.2-2.6 | — | |

Safe to deploy standalone: yes for every task given the ordering above.

Not carried: none. Success Criteria map to tasks: owner CRUD of registries and images (2.2), allowed services (2.3), GitHub Enterprise apps without exposing keys (2.4), own-account audit read (2.5), cross-account denial and member denial (2.2-2.5 and the sweep in 2.7), audit attribution (2.2-2.4 criteria), admin behavior unchanged (regression criteria in each task), agents list button and Services card (2.6), member isolation across routes (2.7). Priorities and Sequence: shared check first (2.1), pages next (2.2-2.5), list and card after allowed services (2.6), e2e then shipwright after release then docs (2.7, 2.8, 2.9).

HITL scan: no tasks require human steps.

## Pass 3 — 2026-12-15 — specs 3

Spec: `SPEC-0003.md` (spec 3). A gap found while unblocking config-ux-2.6: no task opened the agent Services card to owners and members.

### Design

**Approach.** The API needs no change: since config-ux-1.2 `isSessionRouteAllowed` admits configure callers to `PATCH /agents/{id}` and the services reset route, and neither handler has a field-level admin check on `services`. The remaining gate is the UI: `servicesCard` and the two POST routes in `admin/src/admin-ui.ts` check `c.var.isAdmin`. Switch them to `assertCanManageAgent` (the configure check, as the image card does) and correct the stale "Admin-only" API doc text.

### Breaking Change Safety

Widens access only; no route, field or export removed or renamed. Safe to deploy standalone: yes.

### Tasks

| Task | Repo | Depends on | Complexity |
|---|---|---|---|
| config-ux-3.1 | agent | 1.2, 1.5 | 2 (haiku) |

config-ux-2.6 gains a dependency on config-ux-3.1 (reflected in the Pass 2 task row, tree and dependency table above). config-ux-3.1 blocks config-ux-2.6.

### Dependency Map

```
config-ux-3.1: agent services card for configure callers (needs 1.2, 1.5)
  └─ config-ux-2.6 (also needs 2.1, 2.3)
```

### Decision Log

- Scope of the change: UI-only, because the API already admits configure callers — confirmed by reading `api-auth.ts` and `agents-api.ts`.

## Pass 4 — 2026-12-16 — specs 4

Spec: `SPEC-0004.md` (spec 4; this is roadmap phase 3). Spec 3 was an unplanned follow-up (agent services access, tasks `config-ux-3.x`), so this pass uses milestone 4. Passes 1 to 3 are shipped.

### Design

**Approach.** Regroup the settings sidebar built in `admin-ui-settings-layout.ts` by audience and rename the admin's list of accounts, then hide two kinds of platform-managed rows from non-admin viewers on the agent pages. The coding extension's System crons contribution moves to the Account section in the shipwright repo.

**Sidebar (task 4.1).** `buildSettingsNav` today collects the account-level items into a `platform` list (all already flagged `ownerOnly` after spec 2) and builds the `Account` section only from the `accounts` option. The new build produces three sections: Personal (Preferences); Account (Account, Templates, Registries, Images, Allowed services, GitHub Enterprise, Slack config token, Audit events, each present when its routes are registered, plus extension contributions that name this section); Platform (All accounts, admin-only, present when the accounts routes are registered). Item flags are unchanged (`ownerOnly` for the Account items, `adminOnly` for All accounts), so `filterSettingsNavForRole` and `isSettingsItemVisible` need no change in behavior: members drop to Personal only, owners lose Platform, a viewer with no account still loses the Account item. The Account section no longer depends on the `accounts` option for the items that do not need it. The label "Accounts" becomes "All accounts" in the nav, the page heading and the HTML title; the path `/admin/accounts` and every other path are unchanged, and the `/admin/settings` redirect still goes to the first visible item. `mergeSettingsNavItems` already merges a contribution into an existing section by label (or creates it), so an extension that still contributes to "Platform" keeps working (it gets a Platform section that only it uses) until the shipwright task moves it. Settings page help text is updated to describe the sections.

**Hidden rows (task 4.2).** Credential routes: `renderCredentialRoutesCard` takes the viewer flag. Non-admins get the custom routes only (the `generated` flag on `CredentialRouteItem` already exists) and, when there are none, "No custom credential routes. Platform routes (task store, admin, chat, git) are managed for you." Admins get the custom routes as today plus the generated routes inside a collapsed "Platform-managed routes" section. Owner & identities: the Anthropic identity name, service account id and federation rule id rows render only for platform admins; the owner email row stays for everyone. This is rendering only: the credential routes list API and any data model are untouched, so nothing becomes unreadable for admins or scripts.

**Shipwright (task 4.3).** `coding-settings-nav.ts` moves System crons from section "Platform" to "Account" (still `ownerOnly`). Ordering: contributions are appended to the end of their section. Gated on the released agent change so the Account section exists in the expected shape when the test lists are updated.

**Layers/tests.** Per the spec: unit for `buildSettingsNav` and `filterSettingsNavForRole` per role and with contributions, and for the two card renderers per viewer; smoke for the sidebar per role and the agent Configuration and Access tabs per viewer; e2e through `settings-nav.e2e.ts` and the existing real specs; shipwright smoke and e2e label lists. Existing label assertions are rewritten, not deleted.

**Assumptions to flag.** Nothing in this pass changes permissions (specs 1 and 2 did). The audit event and help-catalogue wording for the Owner & identities tip stays as is.

### Breaking Change Safety

- Labels and groupings only; no path, route or API changes. Consumers of the nav model: the `SettingsNavContribution` contract (`section` is a free-form label) is unchanged, so the shipwright extension keeps working unchanged against the new agent build (its item lands in a Platform section of its own until task 4.3). Consumers of the changed labels: tests and e2e specs in both repos (updated in 4.1 and 4.3) and docs (4.4); reels and site pages are roadmap phase 5.
- The label "Accounts" is rendered in three places in non-test source (verified by grep): the nav item (`admin-ui-settings-layout.ts:231`) and the accounts page title, heading and detail-page title (`admin-ui-accounts-pages.ts:74, 77, 185`); the OpenAPI tag "Accounts" is an API grouping and is not changed. Other consumers are tests and docs only.
- Task 4.3 renames a section in the shipwright consumer, gated on 4.1 being released.

### Tasks

| Task | Repo | Depends on | Complexity |
|---|---|---|---|
| config-ux-4.1 | agent | — | 3 (sonnet) |
| config-ux-4.2 | agent | — | 3 (sonnet) |
| config-ux-4.3 | shipwright | 4.1@released | 2 (haiku) |
| config-ux-4.4 | agent | 4.1, 4.2 | 1 (haiku) |

### Dependency Map

```
[START]
  ├─ config-ux-4.1: regroup settings sidebar, rename All accounts (no deps)
  │     ├─ config-ux-4.3 (shipwright): System crons into Account (needs 4.1@released)
  │     └─ config-ux-4.4: docs (needs 4.1, 4.2)
  └─ config-ux-4.2: hide platform-managed rows from non-admins (no deps)
        └─ config-ux-4.4
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| config-ux-4.1 | — | 4.3, 4.4 | |
| config-ux-4.2 | — | 4.4 | |
| config-ux-4.3 | 4.1@released | — | |
| config-ux-4.4 | 4.1, 4.2 | — | |

Safe to deploy standalone: yes for every task (4.1 changes labels and grouping only, and old extension contributions keep rendering; 4.3 only moves a section label).

Not carried: none. Success Criteria map to tasks: sidebar per role and the rename (4.1); System crons under Account (4.3); hidden platform routes and identity rows for owners and members, shown to admins (4.2); URLs still resolve (4.1 criteria). Priorities and Sequence: regroup and hiding first (4.1, 4.2), shipwright after release (4.3 edge), docs and e2e last (4.4; e2e is part of 4.1 and 4.2).

HITL scan: no tasks require human steps.

## Pass 5 — 2026-12-16 — specs 5

Spec: `SPEC-0005.md` (spec 5; roadmap phase 4). Passes 1 to 4 are shipped or in flight (the shipwright System crons move, 4.3, is waiting on the sidebar release).

### Design

**Approach.** Replace the five agent sections with six, moving whole cards between section bodies without changing the cards themselves, and keep every old URL and POST redirect working. The New Agent form is regrouped into the same four create-time sections inside its existing single form. Extension cards get new placement names with the old one kept as an alias, so the shipwright consumer migrates after the agent release.

**Sections (task 5.1).** In `admin-ui-pages.ts`, `AGENT_SECTIONS` becomes `general` (label "Overview", still the bare agent path), `automation`, `environment` ("Environment & repos"), `integrations`, `access` ("Access & identity"), `policy`. The internal key `general` is kept for Overview to avoid churning every caller and test; only the label changes. `rawSectionBodies` is rebuilt:
- general: header info, extension header cards, stat strip, the Agent template card (moved from Configuration), Danger Zone; the header line also shows the specialty (already there) and the runtime.
- automation: cron jobs (unchanged).
- environment: environment variables, credential routes, services, repos, the agent image card (the platform-built card now goes into this section) and extension cards placed in this section.
- integrations: tools, plugins, marketplaces, MCP servers.
- access: owner and identities, members, review and patch author allowlists, Slack, GitHub (unchanged cards, still here because Slack and GitHub are identities of the agent), task store tokens.
- policy: Agent Policy and extension cards placed in this section.
`AGENT_POST_SECTIONS` is updated so each POST lands on the tab that now holds its card: `/template/*` to general; `/envs`, `/envs/delete`, `/services`, `/services/:service/reset`, `/repos/*`, `/repos/remove-confirmed`, `/image` to environment; `/tools*`, `/plugins*`, `/marketplaces*`, `/mcp-servers*` to integrations; `/settings` to access when the form carries `restrictSlackToMembers` and to policy otherwise (`settingsRedirectSection`); everything on access, automation and general stays. The existing unit test that scans `admin-ui.ts` keeps guarding that no handler is missing from the map. The section route resolves the retired slugs `configuration` and `extensions` with a 302 to `environment` and `integrations`, preserving the query string, so bookmarks and any redirect still carrying the old path keep working. In-page links and help text that name the old tabs (the repos link, "View on Access tab" wording on the agent page, help-catalogue text) are updated; the role-based card visibility (`canManage`, `canAdminister`, admin-only cards) moves with each card unchanged.

**Extension placements (task 5.2).** `AgentDetailCardPlacement` (`admin-extension.ts`) gains `environment`, `integrations`, `access` and `policy` next to `header`. The existing `configuration` value stays valid, documented as deprecated, and renders in Environment & repos. `admin-ui.ts` groups extension cards by placement into per-section arrays instead of the single `configuration` array, and the platform image card joins the environment array. Removing `configuration` is a later contract change and is not in this pass.

**New Agent form (task 5.3).** `renderNewLocalAgentPage` keeps one form and one submit. Its fieldsets are reordered and titled to match the tabs: Overview (agent template, account, specialty, name, runtime), Environment & repos (repos, credentials and environment overrides), Integrations (none today; the section heading is omitted when empty), Access & identity (Slack, GitHub authentication, member emails, review and patch author allowlists, restrict Slack to members). Field names, validation and the existing show/hide of the Slack and GitHub sections for self-hosted runtimes are unchanged.

**Shipwright (task 5.4).** The coding extension sets the phase methodology card's placement to `policy`, redirects methodology errors to `/admin/agents/:id/policy?error=...`, and changes the GitHub installations summary text to "View on Access & identity" (its link path `/access` is unchanged). Gated on the released agent change so the placement and path exist.

**Layers/tests.** Per the spec: unit for the section list, labels, POST map, placement mapping (including the alias) and the New Agent sections; smoke for every section route, the retired-path redirects with query strings, POST redirects per handler and per-viewer card visibility; e2e through `agents-page.e2e.ts` and the real specs. Existing assertions on the old tab names are rewritten, not deleted.

**Assumptions to flag.**
- The internal section key `general` is kept for Overview; labels and paths are what users see.
- The Agent template card moves to Overview; its Sync UI is reworked in a later phase.
- The New Agent form stays a single form with titled sections, not a multi-step flow.

### Breaking Change Safety

- Renames and removals found: the section paths `configuration` and `extensions` (consumers: bookmarks, POST redirect targets, the shipwright redirect at `admin-ui-coding.ts:722`, tests); the section labels (tests, docs); the `configuration` placement (consumer: shipwright `admin-ui-agent-cards.ts:240`). Atomic or add-migrate-remove: the retired paths are kept as redirects inside the same task that removes them (atomic for users); the `configuration` placement is kept as an alias, the shipwright consumer migrates in 5.4, and removal is deferred to a later contract task (add, then migrate, then remove).
- Until 5.4 lands, shipwright's methodology card (placement `configuration`) appears in Environment & repos through the alias, and its error redirect reaches that tab through the retired-path redirect. Both are working states.
- `docs/platform/*` in shipwright is regenerated by the platform bump PR and is not edited by hand.

### Tasks

| Task | Repo | Depends on | Complexity |
|---|---|---|---|
| config-ux-5.1 | agent | — | 4 (sonnet) |
| config-ux-5.2 | agent | 5.1 | 3 (sonnet) |
| config-ux-5.3 | agent | 5.1 | 3 (sonnet) |
| config-ux-5.4 | shipwright | 5.1@released, 5.2@released | 2 (haiku) |
| config-ux-5.5 | agent | 5.1, 5.2, 5.3 | 3 (sonnet) |
| config-ux-5.6 | agent | 5.1, 5.3 | 1 (haiku) |

### Dependency Map

```
[START]
  └─ config-ux-5.1: six agent sections, card moves, redirects (no deps)
        ├─ config-ux-5.2: extension card placements, alias (needs 5.1)
        │     ├─ config-ux-5.4 (shipwright): methodology in Policy (needs 5.1, 5.2 released)
        │     └─ config-ux-5.5: e2e (needs 5.1, 5.2, 5.3)
        ├─ config-ux-5.3: New Agent form sections (needs 5.1)
        │     ├─ config-ux-5.5
        │     └─ config-ux-5.6: docs (needs 5.1, 5.3)
        └─ config-ux-5.6
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| config-ux-5.1 | — | 5.2, 5.3, 5.4, 5.5, 5.6 | |
| config-ux-5.2 | 5.1 | 5.4, 5.5 | |
| config-ux-5.3 | 5.1 | 5.5, 5.6 | |
| config-ux-5.4 | 5.1@released, 5.2@released | — | |
| config-ux-5.5 | 5.1, 5.2, 5.3 | — | |
| config-ux-5.6 | 5.1, 5.3 | — | |

Safe to deploy standalone: yes for every task given the ordering above (5.1 keeps the retired URLs as redirects; 5.2 keeps the old placement as an alias; 5.4 only adopts the new names).

Not carried: none. Success Criteria map to tasks: six tabs, card placement, redirects and POST landings, Overview specialty and runtime (5.1); extension placements and the alias (5.2); grouped New Agent page (5.3); shipwright methodology card in Policy (5.4). Priorities and Sequence: sections first, then placements and the form (5.1 then 5.2 and 5.3), shipwright after release (5.4 edges), e2e and docs last (5.5, 5.6).

HITL scan: no tasks require human steps.

## Pass 6 — 2026-12-16 — specs 6

Spec: `SPEC-0006.md` (spec 6; roadmap phase 6). Roadmap phase 5 (docs and reels) is skipped: the reel build needs the reference Mac's system voice and the sizzle plugin, which agents do not have, and agent docs ride with each phase. Passes 1 to 5 are shipped or in flight (phase 4's tasks 5.2 to 5.6 are still queued).

### Design

**Approach.** Make the reconcile engine previewable without changing what it does, put a Sync action on the agent's template card that shows that preview first, compute one Built-in / Template / Custom label for every row from the merged template, and lay the template editor out like the agent page with the specialist layer visible. The engine's behavior (automatic fan-out on template edits, boot reconcile, source markers) is untouched.

**Preview and sync service (task 6.1).** `agent-template-reconcile.ts` runs everything for one agent in a single transaction (`run(tx, agentId)`), so a preview runs the same code and then rolls the transaction back, returning the result it computed. New `preview(agentId)` runs `run` inside a transaction that is always rolled back and returns `TemplateReconcileResult` plus two additions computed in the same transaction: the template `setting` drift (reusing the logic behind `templateSettingDrift` in `admin-ui.ts`, moved to a shared function) and the count, per kind, of rows left alone because they are Custom or tombstones whose (kind, key) the merged template defines. New `sync(agentId)` runs `run` and then applies setting drift for an explicit user action, ignoring `templateDetached` (today a detached agent is skipped) without changing the flag. Phase methodology runs through its port after the commit, so it is not previewed; the preview reports it as "applied after sync". Nothing else about `reconcile`, `reconcileScope` or `reset` changes. Concurrency: a preview in a rolled-back transaction takes the same row locks a reconcile would for its duration; it is short and never blocks beyond that.

**Agent template card (task 6.2).** On the Overview card, replace the buttons with: a primary **Sync with template** (a GET page `/admin/agents/:id/template/sync` that renders the preview and a confirm form; `POST /admin/agents/:id/template/sync` applies and redirects to Overview with a banner); **Reset to template** (existing `/template/reset`, now with a confirm step); and **Stop following template** / **Follow template again** (existing detach and reattach, as secondary links). The "Apply template settings" button and its route are removed because Sync applies the same drift; `AGENT_POST_SECTIONS` and the audit action registry are updated in the same change (a new `agent.template.sync` action; the historical `agent.template.apply-settings` event name is only a string in stored events and stays readable). Permission: the configure check, like the existing template routes.

**Source labels (task 6.3).** One function turns (row source, winning layer) into Built-in, Template or Custom: stored source `custom` is Custom; stored source `template` is Built-in when the merged template's winning layer for that (kind, key) is the specialist default and Template for any account layer; system crons (`system = true`) are Built-in. The agent page handler resolves the agent's merged template once per request and passes a lookup to the row renderers (environment variables, tools, plugins, marketplaces, crons). Stored data and the engine are unchanged. The existing "from image" marketplace marker is kept. The same function and strings are exported so the coding extension can reuse them.

**Template page (tasks 6.4 and 6.5).** `admin-ui-templates-pages.ts` renders its eight cards today. Regroup them under headings that use the agent section names in tab order (Automation: crons; Environment & repos: environment variables; Integrations: tools, plugins, marketplaces; Access & identity: GitHub App permissions and the restrict-Slack setting; Policy: review-on-request and phase methodology), splitting the Agent settings card by setting, with every form and field name unchanged. Then, when an agent type is selected, resolve the specialist default set for it (`resolveSpecialtyDefaultSet` with the extension's `specialtyDefaults` hook, falling back to the built-in type) and show its crons, tools and plugins as read-only "Built-in" rows above the account rows with an Override action that opens the existing add form prefilled with that row's key and value. Overriding creates an ordinary account item, which the merge already ranks above the specialist layer.

**Shipwright (task 6.6).** `renderPhaseMethodologyCard` and the system crons page switch their badge strings to Built-in, Template and Custom through the exported function once it is released.

**Layers/tests.** Unit for the preview and sync result shapes, the label function, the template page grouping and the card states; integration with a real database that preview writes nothing and equals what sync then does, that Custom rows and tombstones survive sync, and that sync on a detached agent applies once and stays detached; smoke for the sync routes and the template page per viewer; e2e through the existing real specs.

**Assumptions to flag.**
- The preview shows counts per kind and the lists of drifting settings and conflicts, not one line per row; a per-row preview is a later refinement.
- Template edits keep propagating automatically to agents that follow (engine unchanged); whether that should change is decided after real use.
- The apply-settings route is removed, not kept; nothing outside the agent card calls it (verified by grep in both repos).

### Breaking Change Safety

- Removal found: `POST /admin/agents/:id/template/apply-settings` and its button. Callers: the agent template card only (grep in both repos; its audit action registry entry and the `AGENT_POST_SECTIONS` entry). Removed in the same task that adds Sync (atomic).
- Renames: badge strings "template"/"custom" to "Template"/"Custom" and "Built-in" for specialist-default rows. Consumers: tests and docs in the agent repo (updated in 6.3, 6.7, 6.8) and the coding extension's own badges (6.6, gated on the 6.3 release). Until 6.6 lands the extension's rows say "template" and "custom" next to the new labels: a working but inconsistent interim.
- Everything else is additive (new service methods, new routes, new rendering).
- Files shared with phase 4 (`admin-ui.ts`, `admin-ui-pages.ts`): 6.2 and 6.3 depend on 5.2 and 5.3 so the edits land in order.

### Tasks

| Task | Repo | Depends on | Complexity |
|---|---|---|---|
| config-ux-6.1 | agent | — | 4 (sonnet) |
| config-ux-6.2 | agent | 6.1, 5.2, 5.3 | 4 (sonnet) |
| config-ux-6.3 | agent | 5.2, 5.3 | 4 (sonnet) |
| config-ux-6.4 | agent | — | 3 (sonnet) |
| config-ux-6.5 | agent | 6.4 | 3 (sonnet) |
| config-ux-6.6 | shipwright | 6.3@released | 2 (haiku) |
| config-ux-6.7 | agent | 6.2, 6.3, 6.5 | 3 (sonnet) |
| config-ux-6.8 | agent | 6.2, 6.3, 6.5 | 1 (haiku) |

### Dependency Map

```
[START]
  ├─ config-ux-6.1: preview and forced sync in the reconciler (no deps)
  │     └─ config-ux-6.2: Sync with template card and preview (needs 6.1, 5.2, 5.3)
  ├─ config-ux-6.4: template page grouped by agent section (no deps)
  │     └─ config-ux-6.5: Built-in rows with Override (needs 6.4)
  └─ (phase 4) config-ux-5.2, 5.3
        ├─ config-ux-6.2
        └─ config-ux-6.3: Built-in / Template / Custom labels (needs 5.2, 5.3)
              └─ config-ux-6.6 (shipwright): same labels in the extension (needs 6.3@released)
  config-ux-6.7: e2e (needs 6.2, 6.3, 6.5)
  config-ux-6.8: docs (needs 6.2, 6.3, 6.5)
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| config-ux-6.1 | — | 6.2 | |
| config-ux-6.2 | 6.1, 5.2, 5.3 | 6.7, 6.8 | |
| config-ux-6.3 | 5.2, 5.3 | 6.6, 6.7, 6.8 | |
| config-ux-6.4 | — | 6.5 | |
| config-ux-6.5 | 6.4 | 6.7, 6.8 | |
| config-ux-6.6 | 6.3@released | — | |
| config-ux-6.7 | 6.2, 6.3, 6.5 | — | |
| config-ux-6.8 | 6.2, 6.3, 6.5 | — | |

Safe to deploy standalone: yes for every task given the ordering above (the removed route is replaced in the same task).

Not carried: none. Success Criteria map to tasks: template page grouping (6.4), Built-in rows and Override (6.5), labels on the agent page and in the extension (6.3, 6.6), preview, sync, detached sync and the card actions (6.1, 6.2). Priorities and Sequence: preview then card (6.1, 6.2), labels and page layout in parallel (6.3, 6.4), Built-in rows after layout (6.5), shipwright after release (6.6 edge), e2e and docs last (6.7, 6.8).

HITL scan: no tasks require human steps.

## Pass 7 — 2026-12-16 — follow-up to pass 6 (no new spec)

Spec: none new. Unblocks `config-ux-6.6`, which was blocked because `sourceLabel` (task 6.3) ships inside `@app-vitals/agent-admin` 5.29.0 but is not re-exported from any package entrypoint (verified against the published 5.29.0 tarball and agent main: `entrypoints/ui.ts` does not export it). Shipwright is already pinned to 5.29.0, so the fix is an export plus a version bump, not just a bump.

### Design

**Approach.** Add the missing export to the curated `./ui` entrypoint (an addition, so non-breaking), publish, then bump the shipwright pins to that release so 6.6 can import the shared function and strings.

**Export (task 7.1, agent).** In `admin/src/entrypoints/ui.ts` re-export `sourceLabel`, `SOURCE_LABEL_BUILT_IN`, `SOURCE_LABEL_TEMPLATE`, `SOURCE_LABEL_CUSTOM` and the types `SourceLabel`, `SourceLabelInput`, `TemplateLayerLookup` from `../agent-source-label.ts`. Update `entrypoints.surface.unit.test.ts`. The `./ui` entry is already in the package exports; no `package.json` change.

**Bump (task 7.2, shipwright).** Bump `@app-vitals/agent-admin` to the release carrying 7.1 in the root, `admin` and `agent` `package.json` files, and keep `@app-vitals/agent-lib` and `@app-vitals/agent-runtime` on the same version (they release in lockstep: every pin is 5.29.0 today), plus `bun.lock`. Depends on `config-ux-7.1@released`; `@released` was checked against tasks in `app-vitals/agent` (for example `config-ux-1.1` is `released`).

**6.6.** Its edge `config-ux-6.3@released` is already satisfied; it additionally depends on `config-ux-7.2` (merged is enough: the bump is in the repo once 7.2 merges).

### Tasks

| Task | Repo | Depends on | Blocks |
|---|---|---|---|
| config-ux-7.1 | app-vitals/agent | — | 7.2 |
| config-ux-7.2 | app-vitals/shipwright | 7.1@released | 6.6 |

Dependency Map: `config-ux-7.1 → (release) → config-ux-7.2 → config-ux-6.6`.

Safe to deploy standalone: yes for both (7.1 is an additive export; 7.2 changes versions only).

Not carried: none.

HITL scan: no tasks require human steps.

## Pass 8 — 2026-12-16 — specs 7

Spec: `SPEC-0007.md` (spec 7; roadmap phase 7). Task ids use milestone 8 because pass 7 (a no-spec follow-up after phase 6, tasks 7.1 and 7.2) took milestone 7. Phases 1 to 6 are shipped.

### Design

**Approach.** Generalize the template `setting` item from a boolean to a typed value through one field registry, record per agent which template value was last applied, and let Sync decide per field with a three-way comparison so nothing changed on the agent is overwritten. Then add the policy fields, repos, image and services to the registry one at a time, and add a coverage manifest that classifies every agent column and child table, with a test that fails on an unclassified one.

**Registry, payload and record (task 8.1).** A new module `admin/src/agent-template-fields.ts` holds one entry per template-able agent field: key, value type (boolean, integer, text, list or structured), a validator, how to read the field from an agent and how to build the agent update that writes it. `agent-template-items.ts` derives `TEMPLATE_SETTING_KEYS`, `isTemplateSettingKey` and the item validation from it (the exports stay, so nothing outside changes), and the template API validates a `setting` item's value with the field's validator (422 on invalid). The two existing boolean settings move into it unchanged. A new nullable column on `Agent` (for example `templateApplied`, JSON) stores the template value last applied per key; the migration is additive and nullable with no backfill. `createAgent` seeding (`resolveSettings`) writes the field values and the record. A pure function classifies each field from the template value, the agent value and the recorded value: apply (agent equals recorded, template differs), leave (agent differs from recorded: changed on the agent), adopt (no record and agent equals template: record it), unchanged. `computeTemplateSettingDrift` (used by the reconcile preview and sync from spec 6 and by the agent page's drift notice) is superseded by this classification (the internal function is replaced; the public type is kept, see Breaking Change Safety); sync applies only apply and adopt, the preview lists all four with the left-alone ones counted as customized. This closes the gap where sync overwrote a setting changed on purpose.

**Coverage manifest (task 8.2).** `admin/src/agent-template-coverage.ts` lists every `Agent` scalar and relation (read from the Prisma model at test time) with a status (`template`, `planned` for phase 8 items, or `excluded`), the agent tab it appears on and, for excluded entries, a reason. A unit test enumerates the Prisma datamodel for `Agent` and fails when a field or child relation is missing from the manifest, when an entry names a field that no longer exists, when an excluded entry has no reason, and when a `template` entry has no registry field or template item kind behind it. The template page gains a collapsed "Not in templates, and why" note rendered from the manifest, grouped by tab. The inventory in the spec is the initial content.

**Fields (tasks 8.3 to 8.6).** Each field is a registry entry plus a template page editor, a line in the preview and sync classification, a label on the agent page, and a flip of its manifest row to `template`.
- 8.3 policy fields: auto-post reviews, allow self-review, cleanup merged worktrees, minimum confidence, maximum findings, cleanup after days, review retention days. The validators are extracted from the agent update schema in `agents-api.ts` and shared, so the template save and the agent API cannot disagree. Editors go on the Policy card of the template page; the agent Policy card shows Template or Custom per field from the applied record.
- 8.4 repos: a new `repo` item kind (key `org/repo`, validated like the agent's repo list). Creation adds the template repos. The applied record holds the repo list last applied. Sync adds only template repos that are missing from the agent and not in the applied record; a repo that is in the record but missing on the agent was removed on the agent on purpose and is reported as left alone (removed on the agent), never re-added. Sync never removes a repo; a repo applied earlier and no longer in the template shows in the preview as "no longer in template; remove it manually", so the repo removal open-work check is never bypassed. The Environment & repos card of the template page gets the repo editor; the agent repos card labels each repo Template (in the applied list) or Custom.
- 8.5 image: registry field `imageId`. Saving the template checks the image belongs to the template's account (422 otherwise). Creation passes the value into the existing create path; sync and the "apply" path reuse the same service the agent image API uses, including the workload update and its warning. An image later deleted from the account is a preview conflict and is not applied. The template page gets an image select (account images only).
- 8.6 services: registry field `services` (the compose-style text the agent API accepts). Saving checks it parses and passes the account allowlist; applying re-runs the existing parse, allowlist and digest-pinning pipeline, and an image no longer allowed is a preview conflict. The template page gets a text editor on the Environment & repos card.

**Layers/tests.** Per the spec: unit for the registry validators, the classification function and the manifest guard; integration with a real database for creation seeding with the record, sync classification outcomes, image account check, services allowlist conflict, repos add-only, and preview equals sync; smoke for the template save routes and page per viewer; e2e through the existing real specs. Existing tests that assume a boolean-only `setting` payload are updated, not deleted.

**Assumptions to flag.**
- Settings stay creation-time plus manual Sync; template edits still do not propagate to existing agents' settings automatically (unchanged).
- With no record (all existing agents), a differing value is treated as changed on the agent and left alone; a matching value is recorded. The first sync therefore changes nothing that differs.
- The applied-values record is one JSON column, not one column per field, so adding a field later needs no migration.

### Breaking Change Safety

- Additive: a nullable column, a new item kind, new registry exports. The existing `setting` payload `{ value: boolean }` stays valid for the two existing keys. `TEMPLATE_SETTING_KEYS` and `isTemplateSettingKey` stay exported and are derived from the registry; `computeTemplateSettingDrift` is replaced internally by the classification, with its callers updated in 8.1 in the same change (atomic): `admin-ui.ts` (`templateSettingDrift`, two call sites), `admin-ui-pages.ts` (drift notice), `agent-template-reconcile.ts`, and their tests. The `TemplateSettingDrift` type and the optional `templateSettingDrift?` member of `RenderAgentDetailPageOptions` are public: `renderAgentDetailPage` and the type are exported from the `./ui` entrypoint (`admin-ui-pages.ts`, `entrypoints/ui.ts`). They are therefore kept, with `templateSettingDrift?` marked `@deprecated`, and the new classification is added alongside as a new optional member, so existing callers of `renderAgentDetailPage` keep compiling; removal is left to a later breaking release. No hit in the shipwright repo (grep).
- The new column is nullable with no constraint and no backfill, so no live-data check is needed; existing rows read as "no record".
- New `repo` kind: it is introduced together with the code that validates, seeds and reconciles it (8.4), so no release has to read a `repo` item without handling it.

### Tasks

| Task | Repo | Depends on | Complexity |
|---|---|---|---|
| config-ux-8.1 | agent | — | 5 (opus) |
| config-ux-8.2 | agent | 8.1 | 3 (sonnet) |
| config-ux-8.3 | agent | 8.2 | 4 (sonnet) |
| config-ux-8.4 | agent | 8.3 | 4 (sonnet) |
| config-ux-8.5 | agent | 8.3 | 4 (sonnet) |
| config-ux-8.6 | agent | 8.5 | 4 (sonnet) |
| config-ux-8.7 | agent | 8.4, 8.6 | 3 (sonnet) |
| config-ux-8.8 | agent | 8.4, 8.6 | 2 (haiku) |

### Dependency Map

```
[START]
  └─ config-ux-8.1: typed settings, applied-values record, three-way sync (no deps)
        └─ config-ux-8.2: coverage manifest, guard test, note (needs 8.1)
              └─ config-ux-8.3: policy fields (needs 8.2)
                    ├─ config-ux-8.4: repos (needs 8.3)
                    │     ├─ config-ux-8.7: e2e (needs 8.4, 8.6)
                    │     └─ config-ux-8.8: docs (needs 8.4, 8.6)
                    └─ config-ux-8.5: image (needs 8.3)
                          └─ config-ux-8.6: services (needs 8.5)
                                ├─ config-ux-8.7
                                └─ config-ux-8.8
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| config-ux-8.1 | — | 8.2 | |
| config-ux-8.2 | 8.1 | 8.3 | |
| config-ux-8.3 | 8.2 | 8.4, 8.5 | |
| config-ux-8.4 | 8.3 | 8.7, 8.8 | |
| config-ux-8.5 | 8.3 | 8.6 | |
| config-ux-8.6 | 8.5 | 8.7, 8.8 | |
| config-ux-8.7 | 8.4, 8.6 | — | |
| config-ux-8.8 | 8.4, 8.6 | — | |

Safe to deploy standalone: yes for every task given the ordering above (additive; the internal drift function is replaced together with its callers in 8.1, and the public `templateSettingDrift?` option stays as a deprecated member).

Not carried: none. Success Criteria map to tasks: typed settings, record and no-overwrite sync (8.1); manifest and reasons for exclusions (8.2); policy fields (8.3); repos add-only (8.4); image account check and conflict (8.5); services allowlist conflict (8.6); preview equals sync and end-to-end behavior (8.1 integration tests, 8.7). Priorities and Sequence: registry and record first (8.1), manifest next (8.2), then the fields in order policy, repos, image, services, e2e and docs last (8.7, 8.8).

HITL scan: no tasks require human steps.

## Pass 9 — 2026-12-17 — follow-up to pass 8 (no new spec)

Dependency-contract follow-up for the breaking contract changes in 8.4 (repos template kind, openapi enum `repo`, `resolveRepos` on the admin deps) and 8.5 (`image_deleted` conflict reason). The breaking-change gate requires one task per downstream consumer repo that depends on the originating task `@released`. Consumers come from the conductor lookup for this repo.

### Design

Each consumer upgrades to the first platform release that contains both 8.4 and 8.5. No code in this repo changes.

- `app-vitals/shipwright` pins `@app-vitals/agent-*` in its package.json files and keeps `PLATFORM_VERSION` in `agent/Dockerfile` equal to the `@app-vitals/agent-lib` pin. Both move together.
- `app-vitals/specialists` builds `FROM ghcr.io/app-vitals/agent:${BASE_TAG}` in `image/Dockerfile`. Only `BASE_TAG` moves.

### Tasks

| Task | Repo | Branch | Depends on |
|---|---|---|---|
| config-ux-9.1 | app-vitals/shipwright | chore/platform-release | config-ux-8.4@released, config-ux-8.5@released |
| config-ux-9.2 | app-vitals/specialists | chore/agent-base-tag | config-ux-8.4@released, config-ux-8.5@released |

Safe to deploy standalone: yes (version bumps only; each waits for both releases).

### Decision Log

- Gate edges: `@released` verified reachable, since tasks in this repo reach released (for example config-ux-1.1).
- Spec link: every config-ux spec is already planned; tasks attach to spec 7 as pass 8 did, with no new spec.
- Priority: medium on both.

HITL scan: no tasks require human steps.

## Pass 10 — 2026-12-18 — specs 8

Spec: `SPEC-0008.md` (spec 8; roadmap phase 8). Task ids use milestone 10 because pass 9 (a no-spec follow-up with build upgrades after phase 7) took milestone 9. Phases 1 to 7 are shipped.

### Design

**Approach.** Reuse what phase 7 built for the simple items and what the original template engine already does for rows. Author allowlists are two more registry fields. Default members follow the add-only pattern repos use. MCP servers and custom credential routes follow the row pattern environment variables, tools and plugins use: a `source` column, a template item kind, reconcile that creates, updates, removes and adopts template rows, and tombstones for rows deleted on an agent. Shared credentials are sealed in the template with the same key and routine as secret environment variables.

**Allowlists (task 10.1).** `reviewAuthorAllowlist` and `patchAuthorAllowlist` are list fields in `agent-template-fields.ts`, validated with the GitHub login rule the agent API uses (shared, not copied). Three-way Sync treats each list as one value: an agent that still has the recorded list takes the template list; one that changed it is left alone.

**Default members (task 10.2).** A `member` item kind (key = email, lowercased and validated) in the same style as the phase 7 `repo` kind (`agent-template-repos.ts`). Creation adds the members through the existing member service path, so account membership and permission rules behave as when a person is added on the agent page. Sync adds missing members and never removes any; a member applied earlier and no longer in the template shows in the preview as "no longer in template; remove manually". An email that cannot be added is a preview conflict, not an error. The editor warns that members can configure the agent.

**MCP servers (task 10.3).** An `mcpServer` item kind (key = server name). Payload: transport (`stdio`, `http` or `builtin`), command, args, URL, tool allowlist, auth type (`none`, `header`, `oauth`), enabled, and for `header` servers a credentials object. Validation reuses `validateMcpServerInput` from `agent-mcp-server-contract.ts`, so the template and the agent API agree; for `builtin` the item must be named `slack` with its tool allowlist and settings, no command, URL or credentials. The credentials object is sealed in the template by extending `sealTemplateItemPayload` (as the env `value` is) and opened and re-sealed when copied onto an agent, so the same encryption key and decrypt-then-encrypt routine apply. `AgentMcpServer` gets an additive `source` column (`template` or `custom`, default `custom`) in one migration. Reconcile gets an `mcpServer` pass modeled on the plugin and tool passes: missing items are created with source `template`; template rows are updated in place and deleted when no layer defines them; custom rows are never modified; a custom row equal to the template is adopted; deleting a template-sourced row on an agent writes a disabled custom tombstone (the pattern in `agent-envs.ts` and `agent-tools.ts`). An `oauth` item creates the row with no connection; `listResolved` already returns no credentials for an unconnected OAuth server, so no authorization header is sent until it is connected. Because template secrets follow the template, rotating one updates every following agent through the existing fan-out; detached agents are skipped as for every kind.

**MCP editors and states (task 10.4).** The template page gets an MCP servers editor under Integrations (header credentials are write-only: the field is never prefilled, the saved state shows names only, and the editor says every agent in the account gets the credential), the built-in Slack entry as its own small form, and Template or Custom labels on the agent MCP card rows. A template-seeded OAuth server shows as not connected with the Connect form ready (the card already has pending, connected and reconnect-needed states; the not-connected state and Connect action for a row with no connection are verified and added if missing). The built-in Slack entry is shown with a note that it works once the agent has its own Slack connection (verified against the runtime in this task). The template never carries tokens, connection, authorizing user, identity label or OAuth client credentials.

**Credential routes (tasks 10.5 and 10.6).** A `credentialRoute` item kind (key = route name) validated with the rules in `agent-credential-routes.ts`: the name may not collide with a platform-generated route name, the source must be a literal (the shared secret, sealed in the template and copied like the MCP credentials), and `agent-env:` and `github-app` sources are rejected with a 422. An additive `source` column on `AgentCredentialRoute` and a reconcile pass with the same semantics and tombstones as MCP servers. The editor under Environment & repos is write-only for the literal, and the agent Credential routes card (custom rows) shows Template or Custom labels.

**Audit and secrecy (all tasks that touch secrets).** No API response, page, audit event, log line or error message contains a shared credential value: validation messages name fields only; audit events for template changes use key names only, as the MCP and route handlers do with `presentKeys`; the template API returns masked values for sealed payloads as it does for env secrets. Editing templates stays with account owners and platform admins (specs 2 and 4 already granted and limited it).

**Coverage manifest.** Each task flips its manifest rows to `template` (allowlists, members, MCP definitions and shared header credentials, built-in Slack MCP, custom credential routes with shared literals); the remaining exclusions keep reasons (OAuth connection, authorizing user, identity label, `agent-env:` and `github-app` route sources, platform-generated routes).

**Layers/tests.** Unit for item validation per kind, secret sealing and redaction, and the row classification; integration with a real database for creation seeding with decrypt-then-encrypt copies, rotation fan-out, custom rows and tombstones untouched, detached agents untouched, OAuth rows created unconnected, member and allowlist sync outcomes, and preview equals sync; smoke for the template routes and pages per viewer with a check that no credential value appears in any response or HTML; e2e through the existing real specs.

**Assumptions to flag.**
- The OAuth "ready to go" claim holds for providers that register clients automatically. Providers that need a pre-registered client still need per-agent registration, because callback URLs are per agent and server.
- The built-in Slack MCP's behavior before the agent has a Slack connection is verified in 10.4, and the editor note is written to match.
- Members and allowlists are creation plus manual Sync (no automatic propagation); MCP servers and credential routes follow the template live like the other row kinds, including secret rotation.

### Breaking Change Safety

- Additive: two nullable-with-default `source` columns (existing rows read as `custom`, so nothing existing is touched and no backfill is needed), three new item kinds, two new registry fields. No route, field or export is removed or renamed. The coverage manifest guard test (phase 7) forces the manifest to be updated in the same tasks.
- Each new kind is introduced together with the code that validates, seeds and reconciles it.
- No consumers outside the agent repo (the shipwright repo does not read template kinds or these tables; checked by grep when planning phase 7 and unchanged by these tasks).

### Tasks

| Task | Repo | Depends on | Complexity |
|---|---|---|---|
| config-ux-10.1 | agent | — | 3 (sonnet) |
| config-ux-10.2 | agent | 10.1 | 4 (sonnet) |
| config-ux-10.3 | agent | 10.2 | 5 (opus) |
| config-ux-10.4 | agent | 10.3 | 4 (sonnet) |
| config-ux-10.5 | agent | 10.3 | 5 (opus) |
| config-ux-10.6 | agent | 10.4, 10.5 | 4 (sonnet) |
| config-ux-10.7 | agent | 10.4, 10.6 | 3 (sonnet) |
| config-ux-10.8 | agent | 10.4, 10.6 | 2 (haiku) |

### Dependency Map

```
[START]
  └─ config-ux-10.1: author allowlists as template fields (no deps)
        └─ config-ux-10.2: default members, add-only (needs 10.1)
              └─ config-ux-10.3: MCP servers kind, source column, reconcile, shared credentials (needs 10.2)
                    ├─ config-ux-10.4: MCP editors, labels, unconnected OAuth state (needs 10.3)
                    │     ├─ config-ux-10.6: credential route editors and labels (needs 10.4, 10.5)
                    │     ├─ config-ux-10.7: e2e (needs 10.4, 10.6)
                    │     └─ config-ux-10.8: docs (needs 10.4, 10.6)
                    └─ config-ux-10.5: credential routes kind, source column, reconcile (needs 10.3)
                          └─ config-ux-10.6
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| config-ux-10.1 | — | 10.2 | |
| config-ux-10.2 | 10.1 | 10.3 | |
| config-ux-10.3 | 10.2 | 10.4, 10.5 | |
| config-ux-10.4 | 10.3 | 10.6, 10.7, 10.8 | |
| config-ux-10.5 | 10.3 | 10.6 | |
| config-ux-10.6 | 10.4, 10.5 | 10.7, 10.8 | |
| config-ux-10.7 | 10.4, 10.6 | — | |
| config-ux-10.8 | 10.4, 10.6 | — | |

Safe to deploy standalone: yes for every task given the ordering above (additive migrations with defaults; each kind ships with its handling).

Not carried: the roadmap's "security review before merge" for phase 8 (`ROADMAP.md:81`). Nothing in the pipeline can guarantee a human security review, so it is not an acceptance criterion. The standard review includes a security reviewer on every PR, and the secrecy requirement is carried as acceptance criteria instead (10.3 to 10.6, plus a sentinel sweep and value-free rotation previews in 10.5). Everything else maps to tasks: Success Criteria: allowlists (10.1); members add-only (10.2); MCP servers, shared header credentials, built-in Slack entry and rotation (10.3, 10.4); OAuth servers arrive not connected (10.3, 10.4); credential routes and rejected sources (10.5, 10.6); no credential value anywhere (10.3 to 10.6 criteria and the smoke and e2e checks in 10.7); preview and apply behavior (10.1 to 10.6). Priorities and Sequence: allowlists and members first (10.1, 10.2), MCP servers then routes (10.3 to 10.6), e2e and docs last (10.7, 10.8).

HITL scan: no tasks require human steps.

## Pass 11 — 2026-12-18 — follow-up to pass 10 (no new spec)

Dependency-contract follow-up for the breaking contract change in 10.2 (default members on templates). The breaking-change gate on its PR flagged an OpenAPI enum change (template item kind gains `member`, conflict reason gains `member_not_addable`) and an exported-type change (`AdminDeps.agentTemplateReconcileService` gains `resolveMembers`), and reported two downstream tasks missing. It requires one task per downstream consumer repo that depends on the originating task `@released`. Consumers come from the conductor lookup for this repo.

### Design

Each consumer upgrades to the first platform release that contains 10.2. No code in this repo changes.

- `app-vitals/shipwright` pins `@app-vitals/agent-*` in its package.json files and keeps `PLATFORM_VERSION` in `agent/Dockerfile` equal to the `@app-vitals/agent-lib` pin. Both move together. It adapts anything the contract change breaks (exhaustive switches or mocks over the template item kind, conflict reasons or the admin deps).
- `app-vitals/specialists` builds `FROM ghcr.io/app-vitals/agent:${BASE_TAG}` in `image/Dockerfile`. Only `BASE_TAG` moves.

### Tasks

| Task | Repo | Branch | Depends on |
|---|---|---|---|
| config-ux-11.1 | app-vitals/shipwright | chore/platform-release | config-ux-10.2@released |
| config-ux-11.2 | app-vitals/specialists | chore/agent-base-tag | config-ux-10.2@released |

Dependency Map: `config-ux-10.2 → (release) → config-ux-11.1, config-ux-11.2` (independent of each other).

Safe to deploy standalone: yes (version bumps only; each waits for the 10.2 release).

### Decision Log

- Gate edges: `@released` verified reachable, since tasks in this repo reach released (for example config-ux-8.4, releasedAt set).
- Spec link: every config-ux spec is already planned; tasks attach to spec 8 as pass 10 did, with no new spec.
- Scope: only 10.2 is paired here. Later phase-10 tasks that change the contract will need their own pairing.
- Priority: medium on both.

HITL scan: no tasks require human steps.

## Pass 12 — 2026-12-18 — follow-up to pass 10 (spec 8, no new spec)

Dependency-contract follow-up for the breaking contract changes in 10.3 and 10.5 (MCP servers and custom credential routes on templates), plus one shared secret-handling test. The breaking-change gate on those PRs will flag the same OpenAPI enum change pass 11 paired for 10.2 (the template item kind enum gains `mcpServer` and `credentialRoute`) and any new conflict reasons or admin deps those tasks add. Each downstream consumer from the conductor lookup needs one task depending on the originating task `@released`.

**Correction to pass 10.** Pass 10's Breaking Change Safety says there are "no consumers outside the agent repo". That holds for the database tables, which no other repo reads, but not for the generated OpenAPI contract and the exported admin types, which downstream consumers pin. Pass 10's task 10.3 and 10.5 therefore need consumer pairing exactly as 10.2 did in pass 11. Pass 10 is left as written (passes are append-only); this section supersedes it on that point.

### Design

- Each downstream consumer upgrades once, to the first platform release that contains both 10.3 and 10.5, so each task depends on both `@released` edges. That satisfies the gate for both originating tasks with one bump per consumer (the same shape as pass 9, which paired 8.4, 8.5 and 8.6 in one pair).
- The first consumer pins the platform packages in its package.json files and keeps `PLATFORM_VERSION` in its Dockerfile equal to the lib pin. It adapts anything the contract change breaks (exhaustive switches or mocks over the template item kind, conflict reasons or the admin deps).
- The second consumer builds from the platform base image; only its base tag moves.
- Consumer repos and bump branches come from the conductor lookup and are not named here.
- One sentinel sweep (12.3) plants a unique credential value in a template and asserts it never appears in any API response, rendered page, audit event, log line or captured error across creation, sync preview, sync, rotation and validation-failure paths, for both MCP servers and credential routes. 10.5 already carries a sweep criterion for credential routes; 12.3 covers MCP servers and the editor pages and shares one helper.

### Tasks

| Task | Layer | Depends on | Priority |
|---|---|---|---|
| config-ux-12.1 | Shared | config-ux-10.3@released, config-ux-10.5@released | medium |
| config-ux-12.2 | Shared | config-ux-10.3@released, config-ux-10.5@released | medium |
| config-ux-12.3 | Shared | config-ux-10.3, config-ux-10.4, config-ux-10.5, config-ux-10.6 | medium |

Dependency Map: `config-ux-10.3 + config-ux-10.5 → (release) → config-ux-12.1, config-ux-12.2` (independent of each other); `config-ux-10.3 + 10.4 + 10.5 + 10.6 → config-ux-12.3`.

### Breaking Change Safety

Safe to deploy standalone: yes for all three (12.1 and 12.2 are version bumps that each wait for the release; 12.3 adds tests only).

### Decision Log

- Pairing shape: one pair of consumer tasks depending on both 10.3 and 10.5, not one pair per task (confirmed with the owner).
- Gate edges: `@released` verified reachable, since tasks in this repo reach released (for example config-ux-10.2, releasedAt set).
- Spec link: tasks attach to spec 8, as passes 10 and 11 did, with no new spec.
- Scope: 10.4 and 10.6 (editors, labels) add no contract surface the gate classifies, so they are not paired.
- Pass 10 is not rewritten; the correction above supersedes it (append-only passes).
- Priority: medium on all three.

HITL scan: no tasks require human steps.

## Pass 13 — 2026-12-18 — specs 9

Spec: `SPEC-0009.md` (spec 9; roadmap phase 9). Task ids use milestone 13 because the follow-up passes took milestones 3, 7, 9, 11 and 12. Phases 1 to 8 are shipped.

### Design

**Approach.** Three additions to the agent Overview and agent cards in `admin-ui-pages.ts` (a summary card, cross-link buttons, inline sentences) and one independent change to the template page (collapsible sections). Nothing is removed and no permission changes; the existing stat strip, setup checklist page and tooltips stay.

**Configured settings card (task 13.1).** A new renderer builds the card from data `renderAgentDetailPage` already receives: `deriveAgentSetupSteps` for Slack and GitHub (it already returns `connected` and the Access tab href), `agent.repos`, `agent.missingRequiredEnv` and the env var list, the image and services card options, the crons list (active of total), tools, plugins and `mcpServers` (the `McpServerItem` list carries `oauthStatus`: a server that is not connected, pending or reconnect-needed counts as needing authorization), members and the author allowlists, and the template state the template card already uses (following or detached, and the count of fields that differ from the existing drift data). Each row is `{label, text, status: ok | attention | neutral, href}` produced by pure functions so every state is unit-testable; hrefs are the agent's own section paths (`agentSectionPath`), so every viewer who can open the agent can follow them. A heading line counts the rows needing attention. The card sits above the stat strip on Overview; the stat strip and the Danger Zone are unchanged. Members see the same card (it only reports state), with the same links.

**Cross-links (task 13.2).** A small helper returns the link set for a viewer from two flags the page handler already knows or can derive from the caller scope: whether the viewer can configure the account (owner or platform admin; the same `scopeCanConfigureAccount` check spec 2 introduced). Links shown only when true: Slack card to `/admin/settings/slack-config-token`; environment variables card to the template editor scoped to the agent's account and specialty (`/admin/settings/templates` with the existing scope query) at the Environment & repos section anchor; GitHub card to GitHub Enterprise; Services card to Allowed services; agent image card to Images and Registries; the Overview template card to the template editor for the agent's scope. For members nothing is added and the existing ask-an-owner wording on the Services card stays. A smoke test follows every rendered link as the viewer it was shown to and expects 200.

**Inline help (task 13.3).** One sentence under each Agent Policy field, restrict Slack to members, the review and patch author allowlists and the Services card, written from the behavior in code (not copied from memory): the help catalogue entries (`agent-policy`, `restrict-slack-to-members`, `review-author-allowlist`, `patch-author-allowlist`, the services entries) are the starting text and each sentence is checked against the code that reads the setting; where the catalogue and the code disagree, the code wins and the catalogue entry is corrected in the same change. A unit test asserts the sentence exists for every listed control.

**Collapsible template sections (task 13.4).** `sectionsHtml` in `admin-ui-templates-pages.ts` renders an `<h2 id="template-section-...">` and its cards per section. Each section becomes `<details id="template-section-..." class="settings-section">` with a `<summary>` that carries the section title and a one-line summary built by a pure function from the page options' items per kind (for example "Environment & repos: 4 env vars, 2 repos, image set, services set"; "empty" when nothing is set). Sections are collapsed by default and open when: the request URL has that section's anchor (the same ids as today, so existing links keep working, with a few lines of script or the `:target` rule to open the matching `<details>`), a save in one of its cards (today the save redirect returns to the page with only a `?notice=` key; this task makes it carry the section, as a `section` query value or the section anchor, so the right section opens), or a card in the section renders an error. An Expand all / Collapse all control sits beside the scope picker, which stays visible. Each card keeps its own form and Save; the "Not in templates, and why" note is unchanged.

**Layers/tests.** Unit for row status derivation per state, the link helper per role, the section summary builder and open rules, and the inline sentences; smoke for the agent Overview per viewer and agent state, link targets resolving for the viewer shown them, and the template page per viewer with collapsed sections and the open rules; e2e through the existing real specs.

**Assumptions to flag.**
- The summary card counts and links only; it does not add per-row detail or new data fetches.
- The shipwright extension's cards (phase methodology, GitHub installations summary) are not folded into the summary or given inline sentences in this phase.
- Opening a section for an anchor uses a small amount of inline script or `:target` CSS; the sections themselves work without JavaScript when opened by hand.

### Breaking Change Safety

- Additive rendering changes only: no route, field, export or permission is added or removed. Tests that assert the old Overview layout, the template page heading structure (`<h2 id="template-section-...">`) and the card help markup are updated in the same tasks. Consumers of the section ids: in-page anchors and the redirects after saves (kept, same ids); no consumers in the shipwright repo (no references to the template page markup).

### Tasks

| Task | Repo | Depends on | Complexity |
|---|---|---|---|
| config-ux-13.1 | agent | — | 4 (sonnet) |
| config-ux-13.2 | agent | 13.1, 13.4 | 3 (sonnet) |
| config-ux-13.3 | agent | 13.2 | 3 (sonnet) |
| config-ux-13.4 | agent | — | 3 (sonnet) |
| config-ux-13.5 | agent | 13.2, 13.3, 13.4 | 3 (sonnet) |
| config-ux-13.6 | agent | 13.2, 13.3, 13.4 | 1 (haiku) |

### Dependency Map

```
[START]
  ├─ config-ux-13.1: Configured settings card on Overview (no deps)
  │     └─ config-ux-13.2: cross-link buttons (needs 13.1, 13.4)
  │           └─ config-ux-13.3: inline help sentences (needs 13.2)
  └─ config-ux-13.4: collapsible template sections (no deps)
        └─ config-ux-13.2
  config-ux-13.5: e2e (needs 13.2, 13.3, 13.4)
  config-ux-13.6: docs (needs 13.2, 13.3, 13.4)
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| config-ux-13.1 | — | 13.2 | |
| config-ux-13.2 | 13.1, 13.4 | 13.3, 13.5, 13.6 | |
| config-ux-13.3 | 13.2 | 13.5, 13.6 | |
| config-ux-13.4 | — | 13.2, 13.5, 13.6 | |
| config-ux-13.5 | 13.2, 13.3, 13.4 | — | |
| config-ux-13.6 | 13.2, 13.3, 13.4 | — | |

Safe to deploy standalone: yes for every task given the ordering above (rendering only; the old layouts are replaced together with the tests that assert them).

Not carried: none. Success Criteria map to tasks: Overview card states and links (13.1); cross-links per role and resolving targets (13.2); inline sentences matching code (13.3); collapsed template page, summaries and open rules (13.4); nothing removed and tests updated (each task's test criterion); end to end (13.5). Priorities and Sequence: summary card then links then help (13.1, 13.2, 13.3), template sections in parallel (13.4) and before the template link (13.2 edge), e2e and docs last (13.5, 13.6).

HITL scan: no tasks require human steps.

## Pass 15 — 2026-12-21 — specs 10

Spec: `SPEC-0010.md` (spec 10; roadmap phase 5, reopened as a docs pass without reels; the settings search it was first drafted as is deferred and kept in the roadmap). Task ids use milestone 15 because the follow-up passes took milestones 3, 7, 9, 11, 12 and the phase 9 plan took 13 and 14 was not used. All work is in `app-vitals/shipwright`. Phases 1 to 9 are shipped.

### Design

**Approach.** Update the three shipwright-owned pages that were last edited on 2026-12-10, section by section, from sources that are already current: the generated `docs/platform/*` pages (refreshed by the platform bump to 14.1.0) and the agent source in the checkout. No new pages, no navigation changes, no reel changes. The glossary is one large file, so its three edits run in order; the walkthrough and the agent web UI doc follow because they link to glossary anchors.

**What changes where.**
- Task 15.1, glossary "Settings" and "Platform" parts (around the sidebar table and role table) and the "System crons settings" section: the sidebar sections and pages per role (Personal; Account holding Account, Templates, Registries, Images, Allowed services, GitHub Enterprise, Slack config token, System crons and Audit events; Platform holding All accounts only), the rename of Accounts to All accounts, the role table (members: Personal only; owners: manage their own account's registries, images, allowed services and GitHub Enterprise apps, read its audit events, plus Templates, Slack config token, Account and System crons; platform admins: everything and All accounts), "+ New agent" for owners only below their limit, and the "Extending it" rows (the `settingsNavItems` hook names the Account section; owner access to the account API routes is by browser session only).
- Task 15.2, glossary "Agents" section (new agent form and agent detail): the grouped New Agent form and who can create; the six agent tabs and their cards; the Configured settings card; what members, owners and platform admins can do on an agent; the role-aware cross-link buttons; Built-in, Template and Custom labels and Sync with template; platform-managed routes and identity ids shown to platform admins only; the retired `/configuration` and `/extensions` URLs that redirect; the extension card placements (`header`, `environment`, `integrations`, `access`, `policy`, with `configuration` deprecated) in the "Extending it" table, which today still names the old placements and "five sections".
- Task 15.3, glossary templates: a new subsection under Settings describing the template page and everything in spec section 4 (layers, what is and is not template-able and why, shared credentials, OAuth MCP servers arriving not connected, how Sync decides).
- Task 15.4, `admin-console.mdx` and `docs/agent-web-ui.md`: matching updates; keep the anchors other pages link to (for example `#agent-detail--get-adminagentsid` and the Settings anchors); make `site/docs-source-map.json` consistent; the PR description notes the four reels that disagree until rebuilt.

**Accuracy.** Each task's pull request description lists, per section changed, the `docs/platform/*` page or agent source file checked. Where `docs/platform/*` and the code disagree the code wins and the discrepancy is reported in the pull request (not silently resolved). Statements about behavior the docs do not cover are left out rather than inferred.

**Layers/tests.** Docs only: the site's docs tests (`site/tests/docs-admin-console.spec.ts`, the navigation and link checks), the repository's docs content tests and the root `bun test` content tests must pass; a grep for the retired phrases (listed in the spec's success criteria) returns nothing, scoped per task to the phrases in the sections that task edits (15.1 to 15.3 edit only the glossary; 15.4 edits the walkthrough and agent web UI doc and runs the full grep over all three files); the existing reel tests (`scripts/reels.unit.test.ts`) pass unchanged.

**Assumptions to flag.**
- The agent repo is read from the checkout at `repos/agent` on main; behavior that landed after that checkout is verified against `docs/platform/*` instead.
- Reels remain out of date until a human rebuilds them on the reference Mac; this pass does not edit reel sources, because editing source without rebuilding leaves the built reel and its audio out of step.

### Breaking Change Safety

- Documentation text only. The renamed labels (Accounts to All accounts, the six agent tab names) are referenced by the three target pages and their tests; the existing anchors (`#agent-detail--get-adminagentsid` and the Settings and Agents section anchors) are kept so inbound links from other pages keep working, and each task's link check proves it. No code, route or generated file changes; `docs/platform/*` is not edited by hand.

### Tasks

| Task | Repo | Depends on | Complexity |
|---|---|---|---|
| config-ux-15.1 | shipwright | — | 2 (haiku) |
| config-ux-15.2 | shipwright | 15.1 | 3 (sonnet) |
| config-ux-15.3 | shipwright | 15.2 | 3 (sonnet) |
| config-ux-15.4 | shipwright | 15.3 | 2 (haiku) |

### Dependency Map

```
[START]
  └─ config-ux-15.1: glossary Settings, Platform and System crons (no deps)
        └─ config-ux-15.2: glossary Agents section (needs 15.1)
              └─ config-ux-15.3: glossary templates (needs 15.2)
                    └─ config-ux-15.4: walkthrough and agent web UI doc (needs 15.3)
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| config-ux-15.1 | — | 15.2 | |
| config-ux-15.2 | 15.1 | 15.3 | |
| config-ux-15.3 | 15.2 | 15.4 | |
| config-ux-15.4 | 15.3 | — | |

Safe to deploy standalone: yes for every task (documentation only; anchors kept).

Not carried: none. Success Criteria map to tasks: no retired labels or phrases (15.1 to 15.3 each grep the glossary sections they edit; 15.4 greps the walkthrough and agent web UI doc and runs the full grep over all three files), Settings and Agents and Templates match the sources with sources listed (15.1, 15.2, 15.3), anchors resolve and docs tests pass (every task), reels unchanged and mismatch noted (15.4). Priorities and Sequence: Settings and System crons, then Agents, then Templates, then walkthrough and agent web UI doc (15.1 to 15.4).

HITL scan: no tasks require human steps (the reel rebuild is explicitly out of scope and noted for a human).
