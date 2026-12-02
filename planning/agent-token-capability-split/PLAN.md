# Plan: agent-token-capability-split

Repo: `app-vitals/agent`. Spec: `planning/agent-token-capability-split/PRODUCT-SPEC.md`.

## Pass 1 — 2026-12-02 — specs 1

### Design

**DB.** `AgentToken` (`admin/prisma/schema/schema.prisma`) gains `kind`, an enum `AgentTokenKind { runtime, tools }`, `NOT NULL DEFAULT 'runtime'`. Every existing row becomes `runtime`, so nothing changes until a tools token exists. Additive; safe to deploy standalone.

**Business logic (admin).**

- `AgentTokenService.create(agentId, label?, kind = "runtime")` and `validate(raw)` returning `{ agentId, kind }` (`admin/src/agent-tokens.ts`).
- The auth middleware (`admin/src/api-auth.ts`) puts the kind on the caller scope (`scope: { kind: "agent", agentId, tokenKind }`). `AdminScope` gains an optional member; env-key and admin-key callers are never tools-kind.
- A tools-token policy layer rejects the routes in the spec's table with 403, keyed by method and path, and a policy test walks every `/agents/:id/**` route so a new route cannot silently inherit full access.
- `GET /agents/:id/config` returns `env: {}` to tools-kind callers (runtime-kind unchanged).
- Cron create and patch (`agents-api.ts`): a tools-kind caller's `preCheck` must match `plugin:script`; absolute and relative path forms are 403.
- `ensureToolsToken(agentId)`: idempotent. If the agent has no active tools-kind token, or has one but no `SHIPWRIGHT_AGENT_TOOLS_API_KEY` env row (or the row's token was revoked), mint a tools token and store the raw value encrypted in `AgentEnv` as `SHIPWRIGHT_AGENT_TOOLS_API_KEY` with the secret flag. Called from agent provisioning, from admin startup for all agents (backfill), and from `POST /agents/reconcile`.

**Business logic (runtime).** The child-env helper (`lib/child-env.ts`, from the `agent-env-secret-hardening` session) gains the mapping: when `SHIPWRIGHT_AGENT_TOOLS_API_KEY` is present, the child gets `SHIPWRIGHT_AGENT_API_KEY` = that value and does not get the `TOOLS` variable itself. Phase A (fallback): when it is absent, the child keeps the old key and a warning is logged once. Phase B (fail-closed): when it is absent, the child gets no `SHIPWRIGHT_AGENT_API_KEY` and an error is logged. Applied at both spawn points (claude and the cron preCheck).

**APIs.** Token create accepts an optional `kind` (admin and session callers only). Token list shows the kind. The OpenAPI spec is regenerated.

**Views/UX.** The admin token list shows each token's kind.

### Test reasoning

- **unit**: token kind in create and validate; the tools policy table (every denied route 403, allowed routes pass, runtime kind unchanged); `preCheck` pattern; child-env mapping for both phases.
- **integration**: `ensureToolsToken` against a real DB (idempotent, repairs a missing or revoked token, covers many agents); provisioning creates a tools token and the env row; a tools token against a real app instance gets 403 on token mint, env write, tool, plugin and marketplace writes and gets no `env` from `/config`.
- **smoke**: in-process driver proves a runtime-kind token still reads the full config and a tools-kind token does not.

### Complexity risks

- Existing agents must keep working while admin and runtime deploy independently. Phase A (fallback) exists so a runtime that deploys before the backfill still works. Phase B is gated behind a human check, because `app-vitals/agent` tasks stop at `released`, not `deployed`, so no dependency edge can prove admin has rolled out.
- `AdminScope` is exported to consumers: the new member must stay optional (additive-only rule); run the consumer compat check.
- The policy layer must fail closed for new routes: the route-walking test enforces a decision per route.
- `SHIPWRIGHT_AGENT_TOOLS_API_KEY` is a new secret env name: add it to `SECRET_ENV_VARS` (Sentry scrubbing, admin masking), classify it in the child-env lists, and document it (`check:config-docs`).
- Cross-session: this session edits `lib/child-env.ts`, which is added by `agent-env-secret-hardening-1.2` and corrected by `agent-env-secret-hardening-2.1`; the tasks here depend on both merging first.

### Breaking Change Scan

- New column with a default; a new optional member on an exported type; new optional request field. No rename or removal. Safe to deploy standalone: yes for 1.1, 1.2, 2.1 (a tools token that nothing uses yet), 2.2 (fallback keeps old behavior).
- 2.4 (fail-closed) is the only task that can break a running agent: it is gated behind the HITL task 2.3.
- Tools policy (1.2): a skill that today writes env, tools, plugins or marketplaces, or manages tokens, with the agent key would start getting 403. The agent-admin skill documents exactly those (env writes including `GH_TOKEN` rotation, tool toggles, token management); 3.1 updates it. Other skills only read config, crons and runs.

### Tasks

| Task | Title | Layer | Hours | Complexity | Model | Depends on |
|------|-------|-------|-------|------------|-------|------------|
| agent-token-capability-split-1.1 | feat: add a runtime or tools kind to agent tokens and carry it through auth | Database | 3 | 4 | sonnet | agent-token-capability-split-4.3 (added in pass 2) |
| agent-token-capability-split-1.2 | feat: enforce a tools-token route policy | API | 4 | 4 | sonnet | 1.1 |
| agent-token-capability-split-2.1 | feat: mint a tools token per agent and store it in the env bundle | Background | 3 | 4 | sonnet | 1.1, agent-env-secret-hardening-1.2, agent-env-secret-hardening-2.1 |
| agent-token-capability-split-2.2 | feat: give the model's process the tools token, with a fallback | Shared | 2 | 3 | sonnet | 2.1, 1.2 |
| agent-token-capability-split-2.3 | chore: confirm every agent has a tools token and the new runtime (HITL) | CLI | 1 | 1 | haiku | 2.1@released, 2.2@released |
| agent-token-capability-split-2.4 | fix: fail closed when an agent has no tools token | Shared | 1 | 2 | haiku | 2.3 |
| agent-token-capability-split-3.1 | docs: document the tools-token limits and update the agent-admin skill | Shared | 2 | 2 | haiku | 1.2 |

### Dependency Map

```
[PRIOR SESSION]  agent-env-secret-hardening-1.2 (PR open), agent-env-secret-hardening-2.1 (pending)

[START]
  └─ agent-token-capability-split-1.1: token kind (pass 2: needs 4.3, see the pass 2 map)
        ├─ agent-token-capability-split-1.2: tools policy
        │     ├─ agent-token-capability-split-3.1: docs and skill (needs 1.2)
        │     └─ agent-token-capability-split-2.2: child gets tools token (needs 2.1, 1.2)
        └─ agent-token-capability-split-2.1: mint and backfill (needs 1.1 and the prior-session tasks)
              └─ agent-token-capability-split-2.2
                    └─ agent-token-capability-split-2.3 (HITL; needs 2.1@released, 2.2@released)
                          └─ agent-token-capability-split-2.4: fail closed
```

`@released` edges were checked: tasks in `app-vitals/agent` reach `released` (123 of 386 as of this pass). They do not reach `deployed`: the release conductor ends agent-repo tasks at `released` by design and no `deployedAt` was recorded after 2026-11-19, so a `@deployed` edge would block forever.

### Not carried

- "Skills keep working with no changes": enforced by keeping the `SHIPWRIGHT_AGENT_API_KEY` name in the child; no task edits skills except the agent-admin skill in 3.1, whose write instructions are no longer valid.

### Follow-ups (not queued)

- Split a dedicated agent-editable env surface (the "config endpoint and env endpoint" idea) if agents should ever rotate things like `GH_TOKEN` on their own.
- Review what the agent-admin skill should be able to manage (crons, own policy) and whether plugins or marketplaces can ever be agent-installed.
- Rotate the runtime token, and give the pod Secret a rotation path.
- Kubernetes ServiceAccount token is still mounted and readable by the model; Sentry scrubbing and masking only cover names on `SECRET_ENV_VARS`; `GH_APP_INSTALLATION_ID` may be removable (all from `agent-env-secret-hardening`).

### Decision Log

- Option 1 for delivery: the tools token is stored in the env bundle as `SHIPWRIGHT_AGENT_TOOLS_API_KEY` and mapped to `SHIPWRIGHT_AGENT_API_KEY` in the child. No pod Secret rotation. Confirmed in chat.
- Tools tokens cannot write env at all (not an allowlist), and cannot manage tools, plugins, marketplaces or tokens. Confirmed in chat.
- A HITL gate before fail-closed, with `@released` edges into it, because `deployed` is never reached for this repo. Confirmed in chat.
- Cron `preCheck` is limited to `plugin:script` for tools tokens rather than denied outright, so ordinary cron management keeps working.

## Pass 2 — 2026-12-02 — specs (none new; consumer-compat follow-up)

Task 1.1's PR failed the `shipwright consumer compat` check, which runs against shipwright's `main`, so a consumer change has to merge before the agent PR can pass. This pass reviews the whole plan for consumer impact, amends two tasks and adds three.

### Findings

- **Typecheck (1.1).** Three test stubs in shipwright (`admin/src/admin-spec.smoke.test.ts` twice, `admin/src/coding/admin-ui-account-scope.smoke.test.ts` once) build `AgentToken` rows as literals without `kind`. Once `AgentToken` has a required `kind`, they fail with a missing-property error. A fixture helper that compiles against both the current and the next type fixes it, and it must merge first.
- **Migration guard (1.1).** Shipwright's `platform-migrations.unit.test.ts` rejects `CREATE TYPE`, so the Prisma enum is the violation. The same guard accepts `ADD COLUMN ... TEXT NOT NULL DEFAULT ...`, so `kind` becomes `TEXT NOT NULL DEFAULT 'runtime'`, validated in code as `runtime | tools`.
- **Route policy (1.2).** Routes the shipwright coding extension adds under `/agents/:id` are not in the platform spec. They default to allowed (`work-queue` GET and POST, `phase-methodology` GET, `dev-task-adherence`). `PUT /agents/{id}/phase-methodology/{phase}` has no gate beyond agent scope, so a tools token could repoint its own review and patch phases; the policy needs an optional extension hook so shipwright can declare it denied.
- **No shipwright PR needed:** 2.1 (shipwright's admin boots through `startAdmin()`, so the backfill reaches it; new dependencies must be optional; `seed-dev-agent` passes today), 2.2 and 2.4 (shipwright has no `claude` spawns of its own), 3.1 and the `agent-env-secret-hardening` tasks (additive).

### Amendments to existing tasks

- **1.1:** column is `kind TEXT NOT NULL DEFAULT 'runtime'` with no enum; depends on 4.3 (which depends on 4.1). PR #421 is reworked, not replaced.
- **1.2:** adds an optional `toolsTokenPolicy` member to `AdminExtension` (additive) so extensions can declare allow or deny for their own routes; routes with no declaration default to allowed.

### Tasks

| Task | Repo | Title | Layer | Hours | Complexity | Model | Depends on |
|------|------|-------|-------|-------|------------|-------|------------|
| agent-token-capability-split-4.1 | shipwright | test: build agent-token fixtures through a helper that tolerates the new kind field | Shared | 1 | 1 | haiku | — |
| agent-token-capability-split-4.2 | shipwright | feat: deny phase-methodology writes for tools tokens through the extension hook | API | 2 | 3 | sonnet | agent-token-capability-split-1.2@released |
| agent-token-capability-split-4.3 | agent | chore: unblock the token-kind task after the shipwright fixture helper merges (HITL) | CLI | 1 | 1 | haiku | 4.1 |

### Dependency Map

```
agent-token-capability-split-4.1 (shipwright: fixture helper)
  └─ agent-token-capability-split-4.3 (HITL: confirm 4.1 merged to shipwright main)
        └─ agent-token-capability-split-1.1 (amended: needs 4.3)

agent-token-capability-split-1.2
  └─ agent-token-capability-split-4.2 (shipwright: declare the deny through the hook; needs 1.2@released)
```

`4.2` also needs shipwright's pinned `@app-vitals/agent-admin` to include the hook. That arrives through shipwright's normal bump PR after the agent release; if it has not landed when the task starts, the task should block with that reason rather than guess.

### Decision Log

- `kind` is a text column with a default, not a Prisma enum, to satisfy shipwright's additive-migration guard without changing the guard. Confirmed in chat.
- Compat fixes that shipwright needs go in shipwright tasks inside this session, ordered before the agent tasks they unblock. Confirmed in chat.
- Task 1.1 stays blocked until 4.1 has merged; 4.3 is the HITL that unblocks it. Confirmed in chat.

## Pass 3 — 2026-12-02 — specs (none new; restrict the runtime token)

Pass 1 restricts the tools token. The runtime-kind token is still broad: it can mint tokens and write env, tools, plugins, marketplaces and crons, though the runtime never does any of that. This pass adds a denylist for the runtime kind, with a kill switch and a human observation gate before the switch is removed. Task 1.2 is in progress, so it is not amended; everything here is new tasks, plus one amendment to the pending task 4.2.

### What the runtime token actually calls

From a read of `runtime/` in the agent repo and the coding extension in shipwright: `GET /config`, `GET /crons`, `POST /crons/reconcile`, `POST /template/reconcile`, cron run `POST`, `PATCH` and `GET`, `PUT` and `GET /github-installations`, `PUT` and `GET /baked-marketplaces`, `POST` and `GET /chat-tokens/daily`, and `POST /work-queue` (the coding extension's work-queue reporter). The runtime token is used only by runtime code, a closed set, which keeps the risk of a missed route low.

### Design

- **Denylist, not allowlist.** For a runtime-kind token the policy layer from 1.2 returns 403 on: token create, list and revoke; env POST, PATCH and DELETE; tool POST, PATCH and DELETE; plugin POST, PATCH and DELETE; marketplace POST and DELETE; cron create (`POST /crons`) and cron `PATCH` and `DELETE` by id. Everything else, including every route the runtime uses and every route an extension adds, stays allowed. Platform code does not know shipwright's coding routes, so denying `PUT phase-methodology` for the runtime kind is out of scope (accepted gap).
- **Kill switch.** An admin env var `SHIPWRIGHT_RUNTIME_TOKEN_POLICY` with values `enforce` (default) and `off`. With `off`, runtime-kind tokens are not restricted. A one-line log, `[token-policy] runtime token denied METHOD path`, is written on every denial so the observation gate has something to read.
- **Ordering.** After 1.2 (the policy layer) and 2.4 (fail-closed), so tools enforcement and the runtime change do not roll out together.
- **Observation, then removal.** A HITL gate watches the denial log and config-sync health across agents for a full cron cycle after the release; a final task removes the switch once the gate is done.

### Amendment to 4.2 (shipwright, pending)

Also declare `POST /agents/{id}/work-queue` denied for tools tokens. Only the runtime's coding extension posts it (`work-queue-reporter.ts`); a tools token could otherwise forge the admin's queue view. `GET /work-queue` stays allowed because skills read it to investigate crons.

### Tasks

| Task | Title | Layer | Hours | Complexity | Model | Depends on |
|------|-------|-------|-------|------------|-------|------------|
| agent-token-capability-split-5.1 | feat: enforce a runtime-token denylist with an admin kill switch | API | 3 | 3 | sonnet | 1.2, 2.4 |
| agent-token-capability-split-5.2 | chore: observe runtime-token denials across agents (HITL) | CLI | 1 | 1 | haiku | 5.1@released |
| agent-token-capability-split-5.3 | chore: remove the runtime-token policy kill switch | API | 1 | 2 | haiku | 5.2 |

### Dependency Map

```
agent-token-capability-split-1.2 ─┐
agent-token-capability-split-2.4 ─┴─ agent-token-capability-split-5.1: enforce + kill switch
                                          └─ agent-token-capability-split-5.2 (HITL: observe; needs 5.1@released)
                                                └─ agent-token-capability-split-5.3: remove the switch
```

`5.1@released` was checked: tasks in `app-vitals/agent` reach `released`, not `deployed`, so the gate is a HITL.

### Breaking Change Scan

5.1 changes runtime-token behavior but no types: new env var (documented for `check:config-docs`), no new required dependency. A missed runtime route would 403 config sync, which is why the kill switch exists. 5.3 removes the env var introduced in 5.1; an unknown env var is ignored by existing deployments, so removal is safe. Safe to deploy standalone: yes.

### Decision Log

- No observe-only mode in the policy layer; enforce with a kill switch, then observe the denial log under a HITL gate, then remove the switch. Confirmed in chat.
- Runtime denylist covers platform routes only; extension routes default to allowed for the runtime kind. Confirmed in chat.
