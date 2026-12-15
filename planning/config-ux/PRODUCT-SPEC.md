# Product Spec: config-ux, phase 1 — agent members can configure their agents

Session: `config-ux` · Spec 1 · Home repo: `app-vitals/agent` · Also targets: `app-vitals/shipwright`
Roadmap: `planning/config-ux/ROADMAP.md` (phase 1 of 10)

## Problem
Agent management is gated by one predicate, `scopeCanManageAgent` (`admin/src/caller-scope.ts`): platform admins and the owner of the agent's own account. A person who is a member of an agent can only use it (read, ask). The agent page hides every management control from them (`stripManagementControls`), the session API middleware denies every non-read, non-ask route on an agent (`isSessionRouteAllowed`, `admin/src/api-auth.ts`), and MCP server writes are guarded separately (`assertCanManageMcp`, `agents-api.ts`). The intended model is that members of an agent can edit all of that agent's settings, while creating and deleting agents stays with account owners and platform admins.

## Goal
Agent members get the same agent-level configuration abilities that account owners have today, on the agents they belong to, in the UI and the API, without gaining access to other agents, account-level settings, or agent creation and deletion.

## Scope
1. Split the single predicate into two named checks in `caller-scope.ts`:
   - configure: platform admin, owner of the agent's account, or member of the agent;
   - administer (create, delete): platform admin or owner of the agent's account (today's behavior).
2. Route every agent-settings path through the configure check: the admin UI handlers (`assertCanManageAgent` in `admin-ui.ts`, about 43 call sites, and the `canManage` default in `admin-ui-pages.ts`), the session middleware (`api-auth.ts`), the MCP server write guard, and the coding extension's own copy in `shipwright/admin/src/coding/admin-ui-coding.ts`.
3. Keep delete (UI Danger Zone and `DELETE /agents/{id}`) on the administer check.
4. Open one field beyond owner parity: `imageId` becomes editable by the configure tier (admin, owner, member) on the agents they configure, in the UI "Agent image" card and in `PATCH /agents/{id}`. The existing rule stays: the image must belong to the agent's effective account (otherwise 422), so an agent can only use images its account has approved; the card offers only "Platform default" or the account's images.
5. Keep every other field that is platform-admin-only today platform-admin-only: `accountId`, `specialty`, `selfHosted`, `podServiceAccountName`, `githubUsername`, and the admin-only routes (reconcile, federation, installation repos, chat credentials). Otherwise members get parity with owners, no more.

## Out of scope
- Owner access to account-level pages (create, edit, delete registries, images, allowed services and GitHub Enterprise apps; read audit events), roadmap phase 2. Opening `githubUsername` beyond platform admins is not planned.
- Navigation, labels, tabs, templates.
- Agent creation by owners and its quota (phase 2).

## Success Criteria
- A member of agent A can change A's settings, members, Slack and GitHub connections, tokens, env vars, tools, plugins, marketplaces, MCP servers, crons, repos, policy and methodology through the UI and the API.
- The same member gets 403 for every one of those on agent B (not a member, same or other account) and sees no management controls there.
- A member cannot delete agent A and cannot create an agent; the Danger Zone is not shown to them.
- A member or owner can set an agent's image to the platform default or one of its account's images through the UI and API; an image from another account is rejected (422); `githubUsername`, `specialty`, `selfHosted`, `accountId` and `podServiceAccountName` stay platform-admin-only (403 for members and owners).
- Owner and platform-admin behavior is otherwise unchanged.
- One documented predicate pair replaces ad hoc checks in the agent-management paths touched here.

## Priorities & Sequence
1. Helpers first (additive; the old export stays so the shipwright package consumer keeps working).
2. Migrate agent-repo callers (UI, API middleware, MCP).
3. Migrate the coding extension in the shipwright repo after the agent release is available.
4. Docs last.

## Testing Strategy
- Unit: the two predicates across admin, owner (own and other account), member (member and non-member agent), no-account caller, unknown role (fails closed).
- Smoke/integration: route auth sweep over agent-management routes for member / non-member / owner / admin; the session middleware allow and deny matrix; MCP write guard.
- E2E (existing real specs): `member-agents`, `owner-access`, `agent-management`, plus shipwright `member-access` where the coding page changes.
- Existing tests that assert members are read-only on management routes are updated, not deleted, to assert the new matrix.

## Source Map
- `admin/src/caller-scope.ts` (`resolveViewerRole`, `scopeCanManageAgent`, `resolveCallerScope`)
- `admin/src/admin-ui.ts` (`assertCanManageAgent`, `assertAgentAccess`, agent detail and POST handlers)
- `admin/src/admin-ui-pages.ts` (`canManage` default, `stripManagementControls`, Danger Zone)
- `admin/src/admin-ui-mcp-servers.ts`
- `admin/src/api-auth.ts` (`isSessionRouteAllowed`, `MEMBER_USE_ROUTES`)
- `admin/src/agents-api.ts` (`assertCanManageMcp`, PATCH field guards incl. the `imageId` guard, DELETE)
- `admin/src/entrypoints/auth.ts`, `admin/src/entrypoints/expected-surface.ts`
- shipwright `admin/src/coding/admin-ui-coding.ts` (local `assertCanManageAgent`, phase methodology routes)
- docs: `docs/admin-service.md`, `docs/self-serve.md`, `docs/admin-console-glossary.md`
