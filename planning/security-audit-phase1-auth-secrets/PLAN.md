# Plan: security-audit-phase1-auth-secrets

Phase 1 of an external security audit follow-up: small, independent authentication and secrets fixes in the admin service, plus a route-authentication sweep so new routes cannot ship without authentication. Home repo `app-vitals/agent` (admin service); two tasks land in `app-vitals/shipwright`. No product spec; scope was agreed in conversation and tracked in the audit decision notes.

## Design

Approach: ten small fixes, each its own PR with a test, then a sweep helper and per-module sweeps. Nothing changes the OpenAPI documents, the Prisma schema or `lib/admin-types.ts`, so the breaking-change gate does not apply. New exports are additive.

**Business logic / API (admin service)**
- Token revoke is bound to the owning agent; a mismatch behaves like an unknown id (204), so no OpenAPI change.
- Admin API keys are keyed by SHA-256 hash; both lookups go through one helper. The map type is unchanged and no consumer builds it by hand.
- Env secret flags: with no `secretKeys` set, existing flags are preserved on POST and PATCH; an explicit set stays authoritative (the way an operator clears a flag). New credential-looking keys default to secret.
- Startup: in production the admin refuses to start without `SHIPWRIGHT_ENCRYPTION_KEY` unless `SHIPWRIGHT_ALLOW_PLAINTEXT_ENV=true`. Non-production, the local image (generates a key), dev scripts (dummy key) and the chart (generates a key) are unaffected.
- Auth: one factory builds the nine `createAdminAuthMiddleware` instances (three dependency profiles) behind characterization tests; then one `isAdminSession` helper re-derives admin from the allow-list at login, renewal, the API middleware and the console on every request.
- Tools-token policy: undeclared `/agents/**` routes are denied for tools tokens; a boot warning lists undeclared extension routes. Platform routes are already fully declared (a test walks the OpenAPI document). The one undeclared extension route (`GET /agents/all/cron-runs/dev-task-adherence`, admin-only, no callers) is declared denied in the consumer first.

**Views/UX**: the `oauth_state` cookie gets `Secure`; the env form shows a notice that values are visible to the agent.

**Route-authentication sweep**: a helper in `agent-lib` with a structural app type (no `hono` dependency) sends each route an unauthenticated request and requires 401, 403 or a login redirect unless the route is on an explicit public list with a reason. Applied per module group in `agent` (there is no builder for the whole admin app without a database, so the sweep is added per module with in-memory fakes) and to the task store, metrics and admin in `shipwright` after the helper is released.

**DB**: none.

## Decision Log
- Revoke mismatch returns 204 (not 404) to keep the OpenAPI document and contract paths unchanged.
- Encryption key: fail in production unless `SHIPWRIGHT_ALLOW_PLAINTEXT_ENV=true` (opt-out chosen over a hard fail so existing keyless deployments are not broken on upgrade).
- Tools-token default flip plus boot warning lives in `agent` only; the consumer declares its last route first (task order).
- Admin is "email on the allow-list" (the claim is ignored), matching the console's renewal logic.
- Auth middleware consolidated through a factory first, behind characterization tests, then the re-derivation is a small change.
- Sweep split into three tasks in `agent` because there is no whole-app builder; `shipwright` adoption depends on the helper's release (`@released` edge; verified that tasks in `app-vitals/agent` set `releasedAt`).

## Tasks

| ID | Repo | Title | Depends on | Complexity | Model |
|----|------|-------|------------|-----------|-------|
| 1.1 | agent | fix: bind agent token revoke to the owning agent | | 2 | haiku |
| 1.2 | agent | fix: set Secure on the oauth_state cookie | | 1 | haiku |
| 1.3 | agent | fix: hash admin API keys before lookup | | 3 | sonnet |
| 1.4 | agent | fix: keep env secret flags when envs are replaced | | 3 | sonnet |
| 1.5 | agent | feat: default credential-like env keys to secret | 1.4 | 2 | haiku |
| 1.6 | agent | feat: require an encryption key in production unless plaintext is allowed | | 3 | sonnet |
| 1.7 | agent | refactor: build the admin auth middleware through one shared factory | | 4 | sonnet |
| 1.8 | agent | fix: re-derive the admin flag from the allow-list on every session request | 1.7 | 2 | haiku |
| 1.9 | shipwright | fix: declare the fleet dev-task adherence route as denied for tools tokens | | 1 | haiku |
| 1.10 | agent | feat: deny undeclared extension routes to tools tokens | 1.9 | 4 | sonnet |
| 1.11 | agent | feat: warn on the agent env form that values are visible to the agent | | 2 | haiku |
| 2.1 | agent | feat: add a route authentication sweep helper to agent-lib | | 3 | sonnet |
| 2.2 | agent | test: sweep runtime and admin API routes for authentication | 2.1 | 4 | sonnet |
| 2.3 | agent | test: sweep account, principal, template, repo-lookup and GitHub Enterprise routes for authentication | 2.1 | 3 | sonnet |
| 2.4 | agent | test: sweep admin UI routes for authentication | 2.1 | 3 | sonnet |
| 2.5 | shipwright | test: add route authentication sweeps for task-store, metrics and admin | 2.1@released, 1.9 | 4 | sonnet |

## Dependency Map

```
[START]
  ├─ 1.1  1.2  1.3  1.4  1.6  1.7  1.9  1.11  2.1   (no deps)
  ├─ 1.4 ─ 1.5
  ├─ 1.7 ─ 1.8
  ├─ 1.9 ─ 1.10 (consumer declares its route before the default flips)
  ├─ 2.1 ─ 2.2, 2.3, 2.4
  └─ 2.1@released + 1.9 ─ 2.5 (shipwright: dependency bump + sweeps)
```

## Breaking Change Safety

- No contract path (`.shipwright/contract.json`) changes, so the pairing gate does not apply.
- 1.3 changes the keys of an exported map type (type unchanged); no consumer builds it by hand (checked in `shipwright`). 1.1 changes a method signature; the only consumer use is `validate` through a `Pick` type.
- 1.10 changes a default for extension routes; 1.9 declares the only undeclared consumer route first (add, then change), per the migrate-the-consumer-first rule.
- Everything else is additive or internal. Safe to deploy standalone: yes for every task; 1.10 is ordered after 1.9 and 2.5 after the helper's release.

## Notes
- Out of scope for this phase (tracked separately): token-scope fixes, Slack runtime fixes, review/merge integrity, supply chain and repo policy, GitHub App and marketplace, audit trail, chart work.
- The 1.6 opt-out variable must be documented (`check:config-docs`).
