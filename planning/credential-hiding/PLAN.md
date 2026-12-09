# Plan: credential-hiding

Repo: `app-vitals/agent` (platform). Requested by Dan McAulay (Slack, verbal spec). Consumers (`shipwright`, `specialists`) follow via paired tasks.

## Pass 1 — 2026-12-07 — specs none (verbal)

### Goal

Stop the model's process from holding platform credentials (task-store, admin tools key, chat token, git and gh credentials). Today `CHILD_ALLOWED_SECRET_ENV_VARS` passes them on purpose because skills call them with curl, `git` and `gh`.

### Design

**Pattern.** A credential-injecting egress broker, separate from MCP. MCP stays the model-facing tool layer (Slack, Linear, Sentry via the MCP client). Most of what is hidden here is used by scripts and CLIs that speak HTTP, so forcing it through MCP would rewrite ~60 plugin files and give up standard `git`/`gh`. The secret lives only in a non-dumpable process (`PR_SET_DUMPABLE=0`, ptrace_scope 1); the model gets a loopback endpoint that uses it. No sidecar: the only same-uid caller we defend against is the model, which may already use the capability. Policy narrows what it can do; it does not stop use of an allowed action during a live session.

**Business logic / runtime**
- New `runtime/credential-broker*.ts`: loopback HTTP forwarder. Shares the MCP proxy's hardening (non-dumpable, supervisor stdin handoff, config refresh) but is its own module and port.
- Route = name, upstream, credential source (`agent-env:KEY`, `github-app`, or write-only literal), method/path policy. The broker overwrites the auth header; it redacts credential values from responses and errors and writes a JSON audit line per call (never the secret).
- Route types: `http` (task-store, admin, chat), `git` (smart-HTTP forwarder; policy = repo must be in the agent's scope; force-push and ref delete are allowed, branch protection owns the default branch), `gh` (command broker behind `scripts/bin/gh` with a subcommand allowlist).
- GitHub App tokens are minted and held in broker memory; `gh-token` / `gh-token.d/*` stop being written (0600 same-uid files are readable by the model). `signed-push` runs inside the broker.
- Child env: gets broker URLs and a placeholder token so `-z $TOKEN` checks pass. Real tokens leave the child env only in 5.1.

**APIs / DB.** New admin resource `/agents/{id}/credential-routes` (Prisma model + migration, additive). Tools-kind tokens get 403 on writes and on the decrypted `resolved` view; only the runtime key reads `resolved`. HTTP route policy reuses the shape of `admin/src/tools-token-policy.ts` (one table, not a copy).

**Rollout.** Per-agent opt-in routes. A route with no entry leaves today's env behavior untouched; each phase deploys and rolls back alone. Cutover per route group is a HITL task (enable routes for the agent in admin, check skills). 5.1 is the only breaking change.

**Out of scope.** Vitals OS (own phase later), error-scan/Sentry (moving to the MCP client), the Anthropic credential (needs a gateway), egress allow-listing (deployment concern).

### Test reasoning
unit: policy matching, header overwrite, redaction, route config parsing, git scope check. integration: real admin DB for the resource; broker against a fake upstream; real `git` clone/push through the forwarder against a local bare repo. smoke: a same-uid child cannot read broker env/memory; spawned child env lacks real tokens.

### Tasks

| ID | Title | Repo | Deps | Cx / Model |
|----|-------|------|------|-----------|
| credential-hiding-1.1 | feat: credential-routes admin resource | agent | — | 4 / sonnet |
| credential-hiding-1.2 | feat: credential broker core | agent | 1.1 | 5 / opus |
| credential-hiding-1.3 | feat: child env points at broker URLs | agent | 1.2 | 3 / sonnet |
| credential-hiding-2.1 | feat: default routes for task-store, admin, chat | agent | 1.3 | 4 / sonnet |
| credential-hiding-2.2 | HITL: cut over API route group | agent | 2.1 | 1 / haiku |
| credential-hiding-3.1 | feat: git smart-HTTP forwarder | agent | 1.2 | 4 / sonnet |
| credential-hiding-3.2 | feat: App tokens in broker memory | agent | 3.1 | 4 / sonnet |
| credential-hiding-3.3 | feat: signed-push inside broker | agent | 3.2 | 4 / sonnet |
| credential-hiding-3.4 | HITL: cut over git route group | agent | 3.3 | 1 / haiku |
| credential-hiding-4.1 | feat: gh command broker | agent | 3.2 | 4 / sonnet |
| credential-hiding-4.2 | HITL: cut over gh route group | agent | 4.1 | 1 / haiku |
| credential-hiding-5.1 | feat: strip migrated tokens from child env | agent | 2.2, 3.4, 4.2 | 3 / sonnet |
| credential-hiding-5.2 | docs: credential broker guide | agent | 5.1 | 1 / haiku |
| credential-hiding-6.1 | chore: adopt broker (shipwright consumer of 5.1) | shipwright | 5.1@released | 3 / sonnet |
| credential-hiding-6.2 | chore: adopt broker (specialists consumer of 5.1) | specialists | 5.1@released | 1 / haiku |

### Dependency Map

```
1.1 -> 1.2 -> 1.3 -> 2.1 -> 2.2 (HITL) ----------------+
        |                                               |
        +-> 3.1 -> 3.2 -> 3.3 -> 3.4 (HITL) -----------+-> 5.1 -> 5.2
                      |                                 |     +-> 6.1 (@released)
                      +-> 4.1 -> 4.2 (HITL) ------------+     +-> 6.2 (@released)
```

### Breaking Change Safety
1.1-4.1 are additions (new table, new modules, opt-in routes): safe to deploy standalone. 5.1 removes tokens from the child env and shrinks an exported const: breaking, so it waits for every cutover HITL task and is paired with consumer tasks 6.1/6.2 (`5.1@released`, verified reachable: the agent repo has released tasks). 1.1-4.1 touch contract paths but are additive per the repo's classifier, so they are not paired.

### Decision Log
- Broker kept separate from MCP: scripts/CLIs speak HTTP; MCP remains for model-facing tools.
- Credential sources reference the agent env bundle so platform-minted tokens keep rotating; nothing re-entered.
- Git policy: scope only; force-push and delete allowed (Dan: branch protection covers the default branch).
- Opt-in per-agent routes with HITL cutover per route group (Dan).
- No sidecar (Dan): non-dumpable + ptrace_scope already stop same-uid reads.
- Vitals OS and Sentry deferred (Dan). `SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN` moves to runtime-only inside 5.1; the minting recipe is operator-only.

## Pass 2 — 2026-12-08 — specs none (pairing follow-up for 1.2)

### Design

Task 1.2 (broker core) moved the shared method/path matcher into `lib/route-policy` so the broker and the tools-token policy use one implementation. `admin/src/tools-token-policy.ts` still re-exports `ruleMatches` and `normalizePolicyPath` (`export { normalizePolicyPath, ruleMatches };`), kept deliberately because admin exposes `./*` as a subpath export. With the re-export in place the exported-TS classifier sees no removal, so 1.2 is additive and needs no pairing on its own. Pass 1 stated 1.2 was additive; that stays true.

This pass removes the re-export in a new task, 7.0. Nothing outside this repository imports the two functions; the in-repo importers are `admin/src/admin-extension.ts` and `admin/src/tools-token-policy.unit.test.ts`, which 7.0 repoints at `@app-vitals/agent-lib/route-policy` (the unit test's "still exposes" case goes with the re-export). The classifier counts the removal as breaking, so 7.0 is paired with consumer tasks 7.1/7.2 the same way 5.1 is paired with 6.1/6.2.

`ToolsTokenPolicyRule` stays where it is, declared with its own members (the shared rule shape plus a `decision`): it is the tools-token guard's own rule type and a downstream consumer imports it, so it is not a duplicate to delete. Declaring `extends` of the lib type would be cleaner, but the classifier cannot follow an `extends` across packages and reports it as removed members; revisit if the classifier learns to.

This pass adds one bump task per consumer returned by the downstream lookup, on the branch the other plans' consumer bump tasks use (`chore/platform-release` for shipwright, `chore/agent-base-tag` for specialists; see the mcp-proxy and multi-github-apps plans), depending on `7.0@released`. They only bump: no consumer code references the removed functions.

### Tasks

| ID | Title | Repo | Branch | Deps | Cx / Model |
|----|-------|------|--------|------|-----------|
| credential-hiding-7.0 | refactor: remove ruleMatches/normalizePolicyPath re-exports from admin tools-token-policy | agent | — | 1.2 | 2 / sonnet |
| credential-hiding-7.1 | chore: adopt the removal (shipwright consumer of 7.0) | shipwright | chore/platform-release | 7.0@released | 3 / sonnet |
| credential-hiding-7.2 | chore: adopt the removal (specialists consumer of 7.0) | specialists | chore/agent-base-tag | 7.0@released | 1 / haiku |

```
1.2 -> 7.0 -> 7.1 (@released)
         +--> 7.2 (@released)
```

### Breaking Change Safety
7.0 removes two exports from the admin subpath surface: breaking per the classifier, so it is paired with 7.1/7.2 (`7.0@released`, verified reachable: the agent repo has released tasks). 7.1 and 7.2 only consume the released change and are safe to deploy standalone. 1.2 itself is unchanged and stays unpaired.

### Decision Log

- Remove the two matcher re-exports in their own task (7.0) rather than keep wrapper shims; pair once. The re-export existed only because of the `./*` subpath export, and nothing external imports it.
- Consumer edges depend on `7.0@released`, not `1.2@released`: 1.2 does not remove anything, 7.0 is the change that ships the break.
- Keep `ToolsTokenPolicyRule` declared in place instead of deleting it or extending the lib type: a consumer uses it, it carries the guard-specific `decision`, and an `extends` clause is misread by the classifier.
- Edges use the `@released` form: the gate requires it and `@released` is reached in both downstream repos.
- Consumer repos and branches follow the existing consumer bump convention in `planning/mcp-proxy/PLAN.md` and `planning/multi-github-apps/PLAN.md` (shipwright `chore/platform-release`, specialists `chore/agent-base-tag`), never invented. Pass 1's tables carry no Branch column.
