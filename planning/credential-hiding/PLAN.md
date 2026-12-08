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

Task 1.2 (broker core) moved the shared method/path matcher into `lib/route-policy` so the broker and the tools-token policy use one implementation. The admin module that previously defined it, `admin/src/tools-token-policy.ts`, no longer exports `ruleMatches` and `normalizePolicyPath`; it imports them from lib. Nothing outside this repository imports those two functions, but the exported-TS classifier counts the removal as a breaking change, so the gate needs the downstream pairing. Pass 1 stated 1.2 was additive; the matcher move made that wrong for the admin export surface.

`ToolsTokenPolicyRule` stays where it is, declared with its own members (the shared rule shape plus a `decision`): it is the tools-token guard's own rule type and a downstream consumer imports it, so it is not a duplicate to delete. Declaring `extends` of the lib type would be cleaner, but the classifier cannot follow an `extends` across packages and reports it as removed members; revisit if the classifier learns to.

This pass adds one bump task per consumer returned by the downstream lookup, on the branch the lookup names for each, depending on `1.2@released`. They only bump: no consumer code references the removed functions.

### Tasks

| Task | Title | Depends on |
|---|---|---|
| 7.1 | chore: adopt the shared route policy matcher (first consumer) | 1.2@released |
| 7.2 | chore: adopt the shared route policy matcher (second consumer) | 1.2@released |

```
[START]
  └─ 1.2 ─ 7.1, 7.2 (1.2@released)
```

Breaking change safety: 7.1 and 7.2 only consume the released change. Safe to deploy standalone: yes.

### Decision Log

- Remove the two matcher re-exports now (nothing external imports them) rather than keep wrapper shims; pair once.
- Keep `ToolsTokenPolicyRule` declared in place instead of deleting it or extending the lib type: a consumer uses it, it carries the guard-specific `decision`, and an `extends` clause is misread by the classifier.
- Edges use `1.2@released`: the gate requires that form and `@released` is reached in both downstream repos.
- Same bump branches as the other pairing tasks (the lookup's branch, never invented).
