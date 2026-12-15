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
