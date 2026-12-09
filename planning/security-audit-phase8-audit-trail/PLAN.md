# Plan: security-audit-phase8-audit-trail

Phase 8 of an external security audit: an audit trail for admin actions. Home repo: `app-vitals/agent` (the platform admin lives here). No chart or Helm changes.

## Approach

- One `AdminAuditEvent` table plus a structured log line for every audited admin action, written by a single middleware from a declared route-to-action map. Handlers may attach extra typed detail through a small helper (hybrid wiring).
- A drift sweep, modeled on the existing route-authentication sweep, fails when a mutating API route or console form post is neither mapped nor explicitly exempt.
- Admin-only reader (API plus console page), 365-day retention, secure IP handling.

## Investigation findings

- **Existing audit-like code:** `GitHubReconcileAudit` (hard-codes `caller: "admin"` in the GitHub uninstall path), `AgentAsk` (`callerLabel` column), and info-level log lines for a few actions (for example the pod service account change). `callerLabel(caller, scopeKind)` already builds a readable actor string. The auth middleware sets `caller`, `scope` (admin, agent, platform-read, platform-ops) and, for session cookies only, `callerEmail`.
- **Surface:** about 100 mutating API routes (39 on the agent API document, 60 on the platform document) and about 75 console form posts, nearly all in the console module. Account membership, invites, templates and GitHub enterprise routes are mounted separately from the agent routes.
- **Gaps:** no per-request id and no client IP handling anywhere in the admin; nothing reads a forwarded-for header. The server runs on `Bun.serve` with the server object passed to the app, so the socket peer address is available through the framework's connection-info helper.
- **Retention precedent:** only the trial sweepers (periodic loops) exist; no audit retention. Add one following that pattern.
- **Schema:** Prisma schema in `admin/prisma/schema` (single `schema.prisma` plus a coding schema), migrations in `admin/prisma/migrations` named by timestamp. A new table is additive.
- **Contract paths:** the schema, migrations, `admin/openapi.json` and `admin/src` are contract paths. Paired downstream bump tasks are emitted for the two changes that alter the published contract (the new table in 1.1 and the new route in 4.2). The remaining tasks change only internal behavior (no schema, OpenAPI or type change), so they are not paired. The downstream lookup returned two consumers; each gets one bump task gated on both `@released` edges. `app-vitals/agent` tasks reach `released` (verified a task with a non-null `releasedAt`).

## Decisions

1. **Wiring (hybrid):** one middleware writes every event from a declared action map; an `auditDetail()` helper lets handlers attach before/after detail for a few high-value actions. Chosen over per-handler calls (about 175 sites, no drift check).
2. **Failure policy:** emit the structured log line first, then insert best-effort. A failed insert is logged as an error and reported, and never fails the admin action (the audit table shares a database with the action, so a database outage fails the action anyway).
3. **Reader:** platform-admin only, `GET /audit-events` with filters and pagination, plus a console page. Every row stores its account id so an account-owner view can be added later.
4. **Retention:** 365 days by default, configurable through an admin environment variable, 0 keeps rows forever; daily batched sweeper.
5. **Client IP:** `ip` is the socket peer by default. The raw forwarded chain is stored in a separate, unverified `forwardedFor` field. An operator opt-in (trusted proxy hops) makes `ip` the verified client address from the chain. User agent is recorded either way.
6. **What is recorded** (assumption, noted for review): successful mutating requests, 403 (authenticated but denied) and 5xx (failed). Unauthenticated (401) and plain validation or not-found errors are skipped to avoid noise.
7. **Event fields:** id, createdAt, actorKind (admin, platform-read, platform-ops, agent, session, system), actorName, actorEmail, actorScope, action, targetType, targetId, agentId, accountId, outcome (success, denied, failed), statusCode, ip, forwardedFor, userAgent, requestId, detail (JSON). Env and token events record key names and ids only, never values; detail accepts only typed fields and an allowlist of non-secret setting names.
8. **Ordering and conflicts:** the action map is split into per-group modules so the wiring tasks can run in parallel without merge conflicts. The drift sweep starts with a baseline of not-yet-mapped routes that may only shrink; task 3.2 empties it and removes the mechanism.

## Tasks

| Task | Title | Depends on |
|---|---|---|
| 1.1 | feat: audit event table and recorder | none |
| 1.2 | feat: audit request context | 1.1 |
| 1.3 | feat: audit middleware, action map and drift sweep | 1.1, 1.2 |
| 2.1 | feat: audit token and credential changes | 1.3 |
| 2.2 | feat: audit env writes | 1.3 |
| 2.3 | feat: audit agent lifecycle, template and repo actions | 1.3 |
| 2.4 | feat: audit member and account membership changes | 1.3 |
| 2.5 | feat: audit GitHub actions and record the real caller | 1.3 |
| 3.1 | feat: audit plugin, marketplace, tool, server, cron and policy changes | 1.3 |
| 3.2 | refactor: finish route coverage and strict sweep | 2.1-2.5, 3.1 |
| 4.1 | feat: audit retention sweeper | 1.1 |
| 4.2 | feat: audit events read API | 1.1 |
| 4.3 | feat: audit events console page | 4.2 |
| 4.4 | docs: audit trail | 1.3, 4.1, 4.3 |
| 5.1 | chore: adopt the audit trail (first consumer) | 1.1@released, 4.2@released |
| 5.2 | chore: adopt the audit trail (second consumer) | 1.1@released, 4.2@released |

```
[START]
  ├─ 1.1 ─┬─ 1.2 ─┐
  │       ├────────┴─ 1.3 ─┬─ 2.1, 2.2, 2.3, 2.4, 2.5, 3.1 ─ 3.2
  │       ├─ 4.1 ─┐        └──────────────────────────────┐
  │       ├─ 4.2 ─ 4.3 ─ 4.4 (also 1.3, 4.1)             │
  │       └─ 5.1, 5.2 (1.1@released, 4.2@released)
```

Breaking change safety: everything is additive (new table, new route, new middleware that never changes a response). Safe to deploy standalone: yes for each task.

HITL scan: no task requires human steps. Operators opt in to trusted proxy hops through an environment variable; deployment wiring is out of scope.

Not carried: chart or Helm wiring of the new environment variables (later phase); account-owner read access (deferred, rows store the account id for it).

## Pass 2 — 2026-12-08 — specs none (pairing follow-up)

### Design

Task 4.3 adds a help-catalogue entry (`audit-event-outcome`) and a glossary section. The breaking-change gate treats an added help anchor as a contract change that needs one downstream task per consumer, depending on the PR's task `@released` (a docs consumer needs a section for each anchor). Pass 1 paired only the schema and route changes (5.1, 5.2), which depend on 1.1 and 4.2; they are in flight and not changed. This pass adds the missing pairing for 4.3 as a new milestone, one task per consumer returned by the downstream lookup, on the branch the lookup names for each.

### Tasks

| Task | Title | Depends on |
|---|---|---|
| 6.1 | chore: adopt the audit events console page (first consumer) | 4.3@released |
| 6.2 | chore: adopt the audit events console page (second consumer) | 4.3@released |

```
[START]
  └─ 4.3 ─ 6.1, 6.2 (4.3@released)
```

Breaking change safety: 6.1 and 6.2 only consume the released change. Safe to deploy standalone: yes.

### Decision Log

- Pairing is needed for the new help anchor only; the classifier's other findings on the 4.3 PR are optional additions.
- New milestone (6) rather than editing 5.1 and 5.2: those tasks are already `pr_open`, so their dependencies are left unchanged.
- Edges use `4.3@released`: the gate requires that exact form, and `@released` is reached in both downstream repos (verified: released tasks in each, plus existing `@released` edges).
- Each new task shares its branch with the existing bump task for the same consumer (the branch the lookup returns); same-branch tasks serialize and ship as one PR.
