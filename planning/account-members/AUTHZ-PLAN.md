# Account roles and authorization (account-members, ACM-7.x)

Follow-up to the account-members session. ACM-1.x to ACM-6.x move per-user and
owner data from email keys to principal ids. This plan adds the role-aware
authorization on top: who sees and does what. It is tracked in the same session
(`account-members`) and numbered `ACM-7.x`.

## Target model

| Role | Sees | Can do |
|---|---|---|
| Admin (platform allowlist) | everything, across all accounts | everything |
| Owner (`AccountMember.role = owner`) | everything in their account | manage the account: Settings, Templates, Slack config token, create agents |
| Member (`AccountMember.role = member`) | only what is tied to the agents they are `AgentMember`s of | use those agents (Chat), see Notifications. No agent creation, no Account page. |

Agent access is already repo-based: the task store resolves an agent token's
repos from the agents service (`Agent.repos`) and scopes every list route by it,
failing closed to no repos. A member is the union of their agents' repos. Agents
are scoped to themselves; members see across all their agents.

## Current state (audited)

- Caller scope (`admin/src/caller-scope.ts`): with the self-serve flag on, an
  account contributes all its agents to any member of it, owner or not. With
  the flag off, non-admins are `AgentMember`-only (member behavior already).
- Settings nav has only `adminOnly`; nothing reads `AccountMember.role`. The
  Settings toolbar entry shows for any account member. Slack config token and
  the Account page mutations already enforce owner; Templates routes accept any
  account member.
- Agent creation (UI and JSON API) checks that the caller has an account, not
  their role.
- Task, PR and session views (`taskStoreViewScope`): `all` / `account` / `none`,
  no role, no repo narrowing. Non-admins get `none` while the flag is off.
- The task store scopes agent tokens by repo; admin tokens are unrestricted
  unless `?accountId=` is passed. There is no admin-token `?repos=` narrowing.
- Notifications (`/admin/settings/notifications`, shipwright) returns 403 to
  non-admins.
- Chat routes use `requireAuth`; per-handler agent scoping is not yet audited.

## Design

1. **Role and scope (agent).** Add a viewer-role resolver (`admin` | `owner` |
   `member`). Account agents contribute to scope for owners only; members are
   `AgentMember`-only regardless of the flag. Types gain optional members only.
2. **Settings (agent).** `ownerOnly` on `SettingsNavItem`, applied in the
   per-request viewer-resolved nav so extension pages get the filtered nav
   unchanged. Settings landing picks the first item visible to the role.
   Templates routes require owner (mirroring the Slack config token). The
   Account page is hidden from members.
3. **Agent creation (agent).** UI and JSON API require owner or admin; owners
   create only in their own account (already stamped from scope).
4. **Chat (agent).** Audit every `/admin/chat/:agentId/...` handler: members
   reach threads only on their agents, owners on their account's agents.
5. **Views (shipwright).** The admin service resolves a member's repo set (union
   of `Agent.repos` over their agents; empty on failure) and passes it to the
   task store via a new admin-token `?repos=` narrowing that reuses the existing
   `repos` scope. Owners use the existing account filter. Sessions have no repo
   column: a session is visible when its tasks' repos are in the set (confirm
   the sessions list routes go through the same scope).
6. **Notifications (shipwright).** Open to any signed-in user for their own
   prefs.

Out of scope, decided separately: enabling the self-serve flag and setting
`Agent.accountId` on existing agents.

## Breaking-change and deploy safety

All changes tighten non-admin behavior or add optional members; no export is
removed or renamed. Producer changes in `app-vitals/agent` are additive for
consumers (`@app-vitals/agent-admin` types gain optional members only). The
shipwright tasks wait on a release gate for the released package version.
Owner-path behavior cannot be exercised in a deployment with the self-serve flag
off, so it is covered by integration tests and verified at the flag decision.

## Tasks

| Task | Repo | Depends on | Notes |
|---|---|---|---|
| ACM-7.1 feat: viewer role and role-aware caller scope | agent | none | |
| ACM-7.2 feat: ownerOnly Settings nav, Templates owner-only, Account page hidden from members | agent | 7.1 | |
| ACM-7.3 feat: agent creation requires owner or admin | agent | 7.1 | |
| ACM-7.4 feat: scope Chat routes to the caller's agents | agent | 7.1 | |
| ACM-7.5 feat: member repo-scope resolver (agent ids to repos) | agent | 7.1 | |
| ACM-7.6 feat: admin-token `?repos=` narrowing on tasks, PRs, sessions | shipwright | none | |
| ACM-7.7 chore: wait for `@app-vitals/agent-admin` with 7.1 and 7.5 in shipwright | shipwright | 7.1, 7.5 | release gate |
| ACM-7.8 feat: Notifications for members; role-scoped Tasks, PRs, Sessions, Queue and Activity | shipwright | 7.6, 7.7 | |
| ACM-7.9 chore: verify admin, owner and member behavior | agent | 7.2, 7.3, 7.4, 7.8 | HITL |

```
[START]
  ├─ ACM-7.1 (no deps)
  │     ├─ ACM-7.2, ACM-7.3, ACM-7.4
  │     └─ ACM-7.5
  │           └─ ACM-7.7 (needs 7.1, 7.5)
  └─ ACM-7.6 (no deps)
        └─ ACM-7.8 (needs 7.6, 7.7)
              └─ ACM-7.9 (needs 7.2, 7.3, 7.4, 7.8)
```

Every task is safe to deploy standalone: yes.

## Decisions

- Session visibility for members is derived from their tasks' repos, not from
  claimed-by or assignment.
- Role checks do not depend on the self-serve flag; account-wide scope for
  owners still does.
