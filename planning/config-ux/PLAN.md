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
  └─ config-ux-2.6 (also needs 2.1, 2.3, 3.1)
```

### Decision Log

- Scope of the change: UI-only, because the API already admits configure callers — confirmed by reading `api-auth.ts` and `agents-api.ts`.
