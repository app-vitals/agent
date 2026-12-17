# Plan: broker-route-policy

## Pass 1 — 2026-12-17 — no spec (verbal request)

### Problem

An agent's key cannot read its own work queue. The credential broker's `admin`
route allows only what `deriveAdminPolicy` builds from the platform
`TOOLS_TOKEN_POLICY` table, so the coding extension's allow rules
(`GET /agents/{id}/work-queue`, `phase-methodology`, `dev-task-adherence`) never
reach it. The broker answers `403 forbidden by credential route policy`. The
`investigate-stuck` skill reads the same route and fails the same way.

The broker's route policy is a second, hand-synced copy of limits the upstreams
already enforce: the admin service applies the tools-token table (deny by
default under `/agents/**`), the task store scopes agent tokens by repo,
assignee and account, and the chat service checks thread ownership.

### Design

- The broker keeps what it exists for: credential hiding and upstream routing.
  It stops applying a method/path policy on the `admin`, `task-store` and `chat`
  routes (allow-all, as the `gh` route already is).
- Admin is the one place that blocks routes, through the tools-token table.
  Adding a rule there is the way to block a route for a tools token.
- Agents may call `DELETE` on task-store and chat resources inside their own
  scope. This was never an intended limit of moving admin behind the broker.
- Admin outside `/agents/**`: `api-auth.ts` lets scoped tokens through when the
  path has no agent id, and `toolsTokenDecision` only denies under `/agents/**`.
  Today the broker list is the only default-deny there; each handler also checks
  its caller (admin, platform key or account owner), and system-cron writes are
  admin-only in the task store. Task 1.1 makes default-deny the rule for
  tools-kind tokens so removing the broker list opens nothing.
- The task-store and chat services' own per-route rules are left as they are.
- The merged "eligible for me" queue endpoint is not built: once the broker
  allows it, an agent's own work-queue snapshot is that view.

### Call-set enumeration (admin calls by skills and the runtime)

First-pass grep of `SHIPWRIGHT_API_URL` across the shipwright plugin and agent,
the agent repo's runtime and lib, and the vitals-os plugin: every call is under
`/agents/<own id>/` (`config`, `crons`, `crons/*/runs`, `envs`, `work-queue`).
Task 1.1 re-runs this with `file:line` and checks each against the handler gate.

### Tasks

| Task | Repo | Depends on | Summary |
|------|------|------------|---------|
| broker-route-policy-1.1 | app-vitals/agent | — | default-deny tools tokens outside `/agents/**` in admin |
| broker-route-policy-1.2 | app-vitals/agent | 1.1 | broker applies no route policy; docs updated |
| broker-route-policy-2.1 | app-vitals/shipwright | — | retire the route-policy guard (only consumer of `TASK_STORE_POLICY`) |
| broker-route-policy-1.3 | app-vitals/agent | 1.2, 2.1 | remove the policy derivation and exports (breaking, `!`) |

```
[START]
  ├─ 1.1 deny tools tokens outside /agents
  │     └─ 1.2 broker applies no route policy
  │           └─ 1.3 remove derivation + exports (also needs 2.1)
  └─ 2.1 retire route-policy guard ──────────┘
```

### Breaking Change Safety

- 1.1 tightens tools tokens on non-`/agents` admin routes. Safe to deploy
  standalone: yes, given the enumeration finds no caller.
- 1.2 changes generated broker policy values only; exports stay. Safe: yes.
- 2.1 removes the only in-repo consumer of `TASK_STORE_POLICY` before the export
  goes. Safe: yes.
- 1.3 removes exported names (add → migrate → remove: 1.2 adds the replacement,
  2.1 migrates the consumer, 1.3 removes). Breaking, so the PR title carries `!`.
  Edges 1.2 and 2.1 are plain (not `@released`): I did not verify that shipwright
  tasks reach `released`, so the flag is dropped per the planning rules.

Not carried: the merged eligible-queue endpoint (see Design); task-store and chat
service rule audits (decided out of scope); follow-up verification tasks.

## Pass 2 — 2026-12-17 — no spec (amendment)

### Why

Task 1.3 removes exported names from the agent package, which the
breaking-change gate classifies as breaking. The gate requires a downstream task
for every consumer the conductor lookup returns, gated on `1.3@released`.

### Tasks

The lookup returned two consumers. Each gets one task that bumps the platform
dependency and adapts to the removal in a single PR, on the branch the lookup
named.

| Task | Repo | Branch | Depends on |
|------|------|--------|------------|
| broker-route-policy-3.1 | app-vitals/specialists | chore/agent-base-tag | 1.3@released |
| broker-route-policy-3.2 | app-vitals/shipwright | chore/platform-release | 1.3@released |

The `@released` flag was verified before use: tasks with a non-null `releasedAt`
exist in both consumer repos (45 and 197).

```
1.3 remove derivation + exports ──@released──┬─ 3.1 specialists bump
                                             └─ 3.2 shipwright bump
```

### Breaking Change Safety

Both tasks are the migrate step for 1.3's removal. 2.1 already removes
shipwright's use of the removed exports, so 3.2 is the dependency bump only.
Safe to deploy standalone: yes.
