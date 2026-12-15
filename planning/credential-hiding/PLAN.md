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

## Pass 3 — 2026-12-08 — specs none (cutover gaps)

### What passes 1 and 2 missed

- Task-store and chat tokens of in-cluster agents are not in the agent env bundle, so the `agent-env:` routes from 2.1 have no credential. The 2.1 integration test supplied all tokens from a fixture.
- Child env is redirected to the broker even when a route has no credential.
- The cutover tasks assume a Credential routes card and apply action that no task built.
- A `git` route with the `github-app` source removes token files `gh` still reads, so cutting git over before gh breaks gh.
- The runtime never sets `SHIPWRIGHT_GH_BROKER_URL`; the command broker leaves the token in a `gh` process the model may read, and requires `-R`.
- Nothing creates routes for new agents before 5.1 removes the real tokens.

These come from reading the code and configuration; the 503 was not reproduced.

### Design

- **Tokens.** The runtime passes the task-store and chat tokens from its own env to the broker, limited to those two names.
- **Missing credential.** Fall back to direct access and warn. Temporary; removed at the end.
- **Platform routes.** Defined once in code and generated per agent by admin. Stored rows are for custom routes only. During migration a per-agent switch per group (endpoint and card); in the end state every agent has them with no operator step.
- **Admin route.** Method and path pairs, so it matches the tools-token table.
- **Cutovers.** API group first (2.2). git and gh are cut over together (3.4 now covers both; 4.2 is cancelled).
- **gh and `SHIPWRIGHT_GH_OWNER`.** Spike first (8.1): real `gh` through a broker socket versus the command broker. The code tasks, owner handling and token exposure are planned in the next pass of this session from the spike result. **3.4 must not be run before that pass has added its tasks as dependencies.**

### Test reasoning

Each fix is tested starting from how a real agent is provisioned (where tokens and URLs actually live), not from a fixture that supplies them. unit: allowlists, generation, policy table. integration: real broker child, real admin DB, real git. smoke: authorization matrix, same-uid reads.

### Tasks

| ID | Title | Repo | Branch | Deps | Cx / Model |
|----|-------|------|--------|------|-----------|
| credential-hiding-8.1 | docs: spike gh through a credential broker socket | agent | docs/credential-hiding-8-1-gh-socket-spike | — | 4 / sonnet |
| credential-hiding-9.1 | fix: supply task-store and chat tokens to the broker from the runtime | agent | fix/credential-hiding-9-1-runtime-tokens | — | 4 / sonnet |
| credential-hiding-9.2 | fix: keep direct access when a broker route has no credential | agent | fix/credential-hiding-9-2-route-fallback | 9.1 | 4 / sonnet |
| credential-hiding-9.3 | fix: keep the tools-token reads in the admin broker route | agent | fix/credential-hiding-9-3-admin-route-reads | — | 3 / sonnet |
| credential-hiding-10.1 | feat: generate platform API routes from code with a per-agent switch | agent | feat/credential-hiding-10-1-generated-api-routes | — | 5 / opus |
| credential-hiding-10.2 | feat: add endpoint to switch platform route groups on and off | agent | feat/credential-hiding-10-2-route-switch-endpoint | 10.1 | 3 / sonnet |
| credential-hiding-10.3 | feat: add Credential routes card to the agent page | agent | feat/credential-hiding-10-3-routes-card | 10.2 | 3 / sonnet |
| credential-hiding-10.4 | feat: generate the git route from the agent's repos | agent | feat/credential-hiding-10-4-generated-git-route | 10.1 | 4 / sonnet |
| credential-hiding-11.1 | feat: turn platform route groups on for every agent | agent | feat/credential-hiding-11-1-routes-default-on | 2.2, 3.4 | 4 / sonnet |
| credential-hiding-11.2 | refactor: remove the route switch, fallback and apply function | agent | refactor/credential-hiding-11-2-remove-scaffolding | 5.1 | 3 / sonnet |
| credential-hiding-11.3 | chore: adopt the credential route scaffolding removal | shipwright | chore/platform-release | 11.2@released | 3 / sonnet |
| credential-hiding-11.4 | chore: adopt the credential route scaffolding removal | specialists | chore/agent-base-tag | 11.2@released | 1 / haiku |

Changes to earlier tasks: 2.2 also depends on 9.1, 9.2, 9.3, 10.3. 3.4 becomes the combined git and gh cutover and also depends on 8.1, 9.2, 10.3, 10.4. 4.2 is cancelled. 5.1 depends on 2.2, 3.4, 11.1.

### Dependency Map

```
[START]
  ├─ 8.1 spike ───────────────────────────────> 3.4
  ├─ 9.1 ─> 9.2 ─────────────────────────────> 2.2, 3.4 (9.2)
  ├─ 9.3 ─────────────────────────────────────> 2.2
  └─ 10.1 ─> 10.2 ─> 10.3 ────────────────────> 2.2, 3.4
        └─> 10.4 ─────────────────────────────> 3.4

2.2 (HITL) + 3.4 (HITL) ─> 11.1 ─> 5.1 (also needs 2.2, 3.4)
5.1 ─> 5.2, 6.1/6.2 (@released)
5.1 ─> 11.2 ─> 11.3, 11.4 (@released)
```

### Breaking Change Safety

8.1 to 11.1 are additive or opt-in and safe to deploy standalone, except that 11.1 changes the default and therefore follows both cutovers. 5.1 stays paired with 6.1/6.2. 11.2 removes an endpoint, exports and a table: breaking, paired with 11.3/11.4 on `11.2@released`.

### Decision Log

- Runtime-supplied tokens over duplicating them in admin or a new source type: no second copy, no schema change.
- Fall back and warn, on condition that a task removes the fallback at the end (11.2).
- Platform routes generated, not stored per agent: keep it simple and do the expected thing.
- Endpoint and card for switching, both temporary controls; the card remains as a status view.
- One combined GitHub cutover.
- gh and owner handling are in scope for the session but planned after the spike; no separate planning task.
- Consumer repos and branches for 11.3/11.4 follow the convention of earlier passes.

## Pass 4 — 2026-12-08 — specs none (gh and owner handling, after the 8.1 spike)

### Design

The spike (`docs/credential-broker-gh-spike.md`, agent PR 648) found that the real `gh` works through a broker unix socket. Writes name their target only by node ID. Writes were recorded and refused, not executed; installation tokens, two orgs and Linux are untested.

- **Socket.** The broker adds the credential for GitHub API hosts only; the runtime writes the `gh` config and placeholder token. This replaces the command broker from 4.1.
- **Repo limit.** Installation tokens of routed agents are restricted to the agent's repos and plugin marketplace repos. PAT agents are limited by the PAT's own grants.
- **No request policy for gh.** Whatever the token permits is allowed.
- **Org selection.** From the request or by resolving the ID; otherwise refuse, with an explicit override in the placeholder. Never a default org.
- **Cutover.** 3.4 stays the single git and gh cutover and includes the two-org check on a live agent.
- **Cleanup.** After 5.1, remove the command broker, wrapper, token files and `SHIPWRIGHT_GH_OWNER`. The git wrapper stays for signed commits.

### Test reasoning

unit: host and owner selection over recorded request bodies. integration: real `gh` on Linux against a fake upstream, two owners, production-shaped provisioning. smoke: the token is unreadable by a same-uid child. Live GitHub behavior with two installations is checked in 3.4.

### Tasks

| ID | Title | Repo | Branch | Deps | Cx / Model |
|----|-------|------|--------|------|-----------|
| credential-hiding-12.1 | feat: add a gh socket listener to the credential broker | agent | feat/credential-hiding-12-1-gh-socket | 8.1 | 5 / opus |
| credential-hiding-12.2 | feat: restrict App tokens to the agent's repos for routed agents | agent | feat/credential-hiding-12-2-restricted-tokens | 10.4 | 4 / sonnet |
| credential-hiding-12.3 | feat: choose the org token for each gh request | agent | feat/credential-hiding-12-3-gh-owner-selection | 12.1 | 5 / opus |
| credential-hiding-12.4 | feat: generate the gh route and configure gh for routed agents | agent | feat/credential-hiding-12-4-gh-route-config | 10.4, 12.3 | 4 / sonnet |
| credential-hiding-12.5 | fix: take the signed-push org from the push remote | agent | fix/credential-hiding-12-5-signed-push-owner | — | 3 / sonnet |
| credential-hiding-13.1 | refactor: remove the gh command broker, token files and owner hint | agent | refactor/credential-hiding-13-1-remove-gh-legacy | 5.1 | 4 / sonnet |
| credential-hiding-13.2 | chore: adopt the gh legacy removal | shipwright | chore/platform-release | 13.1@released | 3 / sonnet |
| credential-hiding-13.3 | chore: adopt the gh legacy removal | specialists | chore/agent-base-tag | 13.1@released | 1 / haiku |

Change to an earlier task: 3.4 also depends on 12.2, 12.3, 12.4, 12.5; the pass 3 instruction not to run it before this pass is satisfied.

### Dependency Map

```
8.1 ─> 12.1 ─> 12.3 ─> 12.4 ─┐
10.4 ─> 12.2, 12.4           ├─> 3.4 (HITL) ─> 11.1 ─> 5.1 ─> 13.1 ─> 13.2, 13.3 (@released)
12.2, 12.5 ──────────────────┘
```

### Breaking Change Safety

12.1 to 12.5 are additive or apply only to routed agents: safe to deploy standalone. 13.1 removes exports, scripts and an env var: breaking, paired with 13.2/13.3 on `13.1@released`.

### Decision Log

- Socket over command broker: no wrapper or `-R`, stdin works, token stays in the broker.
- Repo limit enforced by the token, not by parsing requests.
- Unnamed org: refuse with an explicit override.
- No gh write allowlist: whatever the token permits (a deliberate loosening of the 4.1 allowlist).
- One cleanup task after 5.1 for the command broker, token files and owner hint, to pair consumers once.

## Pass 5 — 2026-12-10 — specs none (git and gh cutover findings)

### Findings from the 3.4 cutover (platform 2.10.0, a two-org App agent)

Worked: git and gh for both orgs with the right token each, signed pushes, writes that name their target by ID, CI log download without the credential, refusal of out-of-scope repos and of requests that name no org, and real dev-task, patch and merge runs.

Failed:
- Signed push is refused when the repo config sets `core.hooksPath`; the agent unset it, disabling the repo's hooks.
- Plain `gh pr create` and bare `gh repo view` fail: `insteadOf` makes git list the loopback URL as the remote.
- The plugin's login lookup (`viewer { login }`) names no org and is refused on multi-org agents.
- A session running when the groups were switched on lost gh auth (token files removed).
- Signed push fails on an empty commit; its audit line does not name the repo.
- Planning: 3.4 depended on releases in this repo only, not on deployment. Consumer tasks sharing a bump branch are one bundle, and any open one makes Bump Agent defer, which blocked the release 3.4 needed.

### Design

- **Signed push.** Allow `core.hooksPath` (the broker already overrides it), handle an empty tree list, name the repo and result in the audit line.
- **Remotes.** The git wrapper, which outlives the cleanup, lists remotes in their `https://github.com/` form; network traffic stays rewritten. Checked locally with a shim and gh 2.102.0.
- **Login lookup.** Add the target repository to the query so the broker picks the org. No broker change and no owner variable. Checked live on both orgs.
- **Switching mid-session.** The gh wrapper and credential helper check before each command and use the current credentials. No retries. Removed with the switch (11.2).
- **Self-hosted.** No separate path: where the broker cannot be hardened it runs anyway and warns.
- **Bump branches.** All consumer tasks except the last per repo move to their own branches and bump by hand. 13.2 and 13.3 stay, so automated bumps remain deferred until the rollout ends.

### Tasks

| ID | Title | Repo | Branch | Deps | Cx / Model |
|----|-------|------|--------|------|-----------|
| credential-hiding-14.1 | fix: accept hooks config and empty commits in brokered signed push | agent | fix/credential-hiding-14-1-signed-push-gaps | — | 3 / sonnet |
| credential-hiding-14.2 | fix: report github.com remote URLs while git is routed through the broker | agent | fix/credential-hiding-14-2-github-remote-urls | — | 3 / sonnet |
| credential-hiding-14.3 | fix: use current GitHub credentials when routes change during a session | agent | fix/credential-hiding-14-3-mid-session-credentials | 14.2 | 3 / sonnet |
| credential-hiding-14.4 | fix: name the repo in the GitHub login lookup | shipwright | fix/credential-hiding-14-4-login-lookup-repo | — | 3 / sonnet |
| credential-hiding-14.5 | chore: bump the platform with the git and gh cutover fixes | shipwright | chore/credential-hiding-14-5-platform-bump | 14.1-14.3@released | 2 / haiku |
| credential-hiding-14.6 | chore: bump the agent base tag with the git and gh cutover fixes | specialists | chore/credential-hiding-14-6-base-tag-bump | 14.1-14.3@released | 1 / haiku |

Changes to earlier tasks:
- 3.4 also depends on 14.4, 14.5, 14.6; it now starts with a deployment check and adds a review run, token refresh after an hour, marketplace sync, a PAT agent and a specialist agent.
- 11.1: agents whose broker cannot be hardened run it with a warning.
- 11.2: also removes the 14.3 fallback.
- 13.1: no longer conditional on excluded self-hosted agents; plain gh must keep working without the wrapper.
- 6.1, 6.2, 11.3, 11.4: own branches. 13.2 and 13.3 unchanged.

### Dependency Map

```
14.1 ───────────┐
14.2 ─> 14.3 ───┴─(@released)─> 14.5, 14.6 ─┐
14.4 ───────────────────────────────────────┴─> 3.4 (HITL) ─> 11.1 ─> 5.1
```

### Breaking Change Safety

14.1 to 14.4 are fixes with additive changes only and apply to routed agents (14.4 sends the same lookup with one more field): safe to deploy standalone. 14.5 and 14.6 only consume the release.

### Decision Log

- Bump deadlock: no code fix in this session; the deferral logic will be reconsidered separately. Bumps are done by hand meanwhile.
- Remote URLs fixed in the git wrapper instead of extending the gh wrapper, so 13.1 can still remove the gh wrapper.
- Login org detected from the repo in the query instead of passing an owner variable or override.
- Mid-session switching: fall back to current credentials before running, rather than retrying after a failure.
- Deployment is covered by ordinary bump tasks plus a first step in 3.4, not a separate HITL task.
- Self-hosted agents: one code path over protection on hosts that cannot be hardened.

## Pass 6 — 2026-12-11 — specs none (PAT agents)

### Finding

Cutting a hosted agent that authenticates with a personal token over to the broker failed: with the git and gh groups on, every `gh` call got `503 credential broker: no credential available for this request`, while task-store and admin calls were fine. The groups were switched off after about a minute. The `git` route was not exercised in that window.

Cause: the broker's gh socket serves tokens only from its App token store. Its own comment says a default-only store covers a PAT, but the runtime's PAT path installs a git credential helper and never gives the broker the token. The generated git and gh routes for an agent with no App name the source `agent-env:GH_TOKEN`, which the broker fills only for its two allowlisted runtime names, so those routes have no credential either.

### Design

- **One holder for every agent type.** The runtime publishes the agent's PAT to the broker as its default token through the sink App tokens use. gh, git and signed push read it from there, for every repo the PAT covers, with no per-org selection.
- **Hide it from the model.** A routed PAT agent's sessions get the placeholder environment App agents get, never the PAT. The runtime keeps its own copy for its own checks.
- **Routes.** The generated git and gh routes use the broker-held token source for every agent; the PAT-specific source and its selection logic are removed, and the Credential routes card counts a PAT as a credential.
- **Cleanup.** 13.1 also removes the PAT-only legacy paths.

### Tasks

| ID | Title | Repo | Branch | Deps | Cx / Model |
|----|-------|------|--------|------|-----------|
| credential-hiding-15.1 | fix: give the broker a PAT agent's token and hide GH_TOKEN from its sessions | agent | fix/credential-hiding-15-1-pat-to-broker | — | 4 / sonnet |
| credential-hiding-15.2 | fix: PAT agents' git and gh routes use the broker-held token | agent | fix/credential-hiding-15-2-pat-route-source | 15.1 | 3 / sonnet |
| credential-hiding-15.3 | chore: bump the platform with the PAT credential fix | shipwright | chore/credential-hiding-15-3-platform-bump | 15.1, 15.2 @released | 2 / haiku |
| credential-hiding-15.4 | chore: bump the agent base tag with the PAT credential fix | specialists | chore/credential-hiding-15-4-base-tag-bump | 15.1, 15.2 @released | 1 / haiku |

Changes to earlier tasks:
- 3.4 also depends on 15.3 and 15.4; its PAT step re-runs on the same agent and checks gh, git and a signed push.
- 13.1 also removes the PAT-only legacy paths.

### Dependency Map

```
15.1 ─> 15.2 ─(@released)─> 15.3, 15.4 ─> 3.4 (HITL) ─> 11.1 ─> 5.1
```

### Breaking Change Safety

15.1 and 15.2 are additive for existing agents: App agents and agents with the groups off behave as before, and only the generated routes' source value for agents with no App changes. Safe to deploy standalone: yes. 15.3 and 15.4 only consume the release.

### Decision Log

- The git route for a PAT agent uses the broker-held token (not `agent-env:GH_TOKEN`): one credential holder across agent types and signed push works; more work than `gh` alone, chosen as the long-term shape.
- Bump tasks on their own branches (as in pass 5); 13.2 and 13.3 stay on the shared bump branches.

## Pass 7 — 2026-12-12 — specs none (task-store route policy)

### Finding

After a hosted agent that authenticates with a personal token was cut over, it reviewed four PRs. The reviews posted, but the broker denied 7 task-store requests: the review-pass record and the posted review id (new endpoints from the plugin's review-pass change), and updates to plan documents. The default task-store route policy allows only GET, POST and PATCH on a fixed path list, and the list was written from the calls the skills made at the time.

Sibling-site scan of every task-store call in the plugin and runtime against the policy found four calls it does not allow: `POST /prs/{id}/review-passes`, `PUT /prs/{id}/review-passes/{commit}/github-review-id` (the PUT method is also missing), `PATCH /documents/{id}` (only `/documents` is listed) and `POST /tasks/{id}/complete` (only `/prs/*/complete` is listed). Token minting and system-cron fire are blocked on purpose. Not caused by the git and gh cutover: the api group has been on for every hosted agent since 2.2. Review pass records and review ids have not reached the task store for any routed agent running the new plugin.

### Design

- **Fix the policy.** Allow the four calls, PUT only on the one path that needs it, and check the plugin version the agents run for any other call outside it (the plan-lock release method). Everything else stays denied.
- **Export the policy** from the admin package (additive) so another repo can check against it.
- **Guard in shipwright CI.** The plugin's call sites and the task-store routes live in shipwright, so a check there extracts every task-store method and path the plugin calls and fails when the exported policy does not allow it, with a short list of calls excluded on purpose. A new endpoint then fails before it merges.

### Tasks

| ID | Title | Repo | Branch | Deps | Cx / Model |
|----|-------|------|--------|------|-----------|
| credential-hiding-16.1 | fix: allow the plugin's task-store calls in the default route policy | agent | fix/credential-hiding-16-1-task-store-policy | — | 3 / sonnet |
| credential-hiding-16.2 | test: fail CI when the plugin calls a task-store path the route policy does not allow | shipwright | test/credential-hiding-16-2-route-policy-guard | 16.3 | 3 / sonnet |
| credential-hiding-16.3 | chore: bump the platform with the task-store route policy fix | shipwright | chore/credential-hiding-16-3-platform-bump | 16.1 @released | 2 / haiku |
| credential-hiding-16.4 | chore: bump the agent base tag with the task-store route policy fix | specialists | chore/credential-hiding-16-4-base-tag-bump | 16.1 @released | 1 / haiku |

Changes to earlier tasks:
- 3.4 also depends on 16.3 and 16.4, and adds a check that a review, a patch and a merge tick leave no denied task-store request in the broker audit log.

### Dependency Map

```
16.1 ─(@released)─> 16.3, 16.4 ─> 3.4 (HITL)
16.3 ─> 16.2
```

### Breaking Change Safety

16.1 only allows more calls and adds an export, so it is additive. Safe to deploy standalone: yes. 16.2 adds a check and no behavior. 16.3 and 16.4 only consume the release.

### Decision Log

- Guard lives in shipwright CI against the agent package's exported policy, not a snapshot in the agent repo: a new endpoint fails before it merges.
- Not caused by the cutover: the policy was already in force; the cutover only surfaced it on a review run.
- Bump tasks on their own branches, as in passes 5 and 6.

## Pass 8 — 2026-12-13 — specs none (error reporting for the helper processes)

### Finding

While checking whether pass 7's fix worked, the only evidence was the broker's audit lines in pod logs. Nothing reaches Sentry from the credential broker or the MCP proxy. Each runs as a separate hardened child process with its own entry point and a locked-down environment. Only the agent server (and the admin service) initialize Sentry, so a policy gap like pass 7's, or a broker crash, is invisible outside pod logs.

Process inventory (one pod): the entrypoint (one-time setup, then starts the agent server), the agent server (initializes Sentry), the MCP proxy child (no Sentry), the credential broker child (no Sentry; its gh socket handler and signed-push helper run inside it), and short-lived children of the agent server (the Claude CLI per run and cron, gh and git calls, small helpers), which report through the server. The two blind spots are the broker and the proxy.

### Design

- **Plumbing.** Pass the Sentry DSN and environment name through the hardened child env allowlist. The DSN is an ingest-only key; the allowlist comment and test are updated to say so. No other variable is added.
- **Init.** Both child entry points initialize Sentry with their own service tag and the agent id, and capture startup failures and uncaught errors. A no-op without a DSN.
- **Broker events.** Denied, unavailable and error decisions and signed-push failures are captured from the redacted audit line, grouped by route, method and path pattern with ids collapsed, and rate-limited. Allowed requests are never sent.

### Tasks

| ID | Title | Repo | Branch | Deps | Cx / Model |
|----|-------|------|--------|------|-----------|
| credential-hiding-17.1 | feat: initialize Sentry in the broker and MCP proxy children | agent | feat/credential-hiding-17-1-child-sentry-init | — | 3 / sonnet |
| credential-hiding-17.2 | feat: report denied and failed broker decisions to Sentry | agent | feat/credential-hiding-17-2-broker-sentry-events | 17.1 | 3 / sonnet |
| credential-hiding-17.3 | chore: bump the platform with broker Sentry reporting | shipwright | chore/credential-hiding-17-3-platform-bump | 17.2 @released | 2 / haiku |
| credential-hiding-17.4 | chore: bump the agent base tag with broker Sentry reporting | specialists | chore/credential-hiding-17-4-base-tag-bump | 17.2 @released | 1 / haiku |

No changes to earlier tasks. 3.4 does not depend on these; its review step can use Sentry once they are deployed.

### Dependency Map

```
17.1 -> 17.2 -(@released)-> 17.3, 17.4
```

### Breaking Change Safety

Everything is additive: a new env allowlist entry, new initialization that does nothing without a DSN, and new events. Safe to deploy standalone: yes. 17.3 and 17.4 only consume the release.

### Decision Log

- Scoped to the broker and proxy children; the agent server and admin already report, and short-lived children report through the server.
- Only failed decisions are sent, never allowed requests, to keep volume and noise down.
- Kept in this session rather than a separate one, since the credential cutover review benefits from it; no dependency edge so the cutover does not wait on monitoring.
- Other spawned processes were inventoried from code only; the admin service's children were not checked.

## Pass 9 — 2026-12-13 — specs none (marketplace fetches and two more policy paths)

### Finding

One hour after the hosted agents were switched to the git and gh routes, the broker audit logs showed two kinds of denial.

- **Marketplace fetches.** The generated git route allows only the repos in the agent's repo list. Two agents have a plugin marketplace repo outside that list (one specialist, one coding agent), so every fetch of it is denied and the runtime's once-a-minute `claude plugin marketplace update` exits 1. Their cached plugins keep working but stop updating. The first denial came after the switch, so the switch caused it. A comparison of all 13 hosted agents' marketplaces with their repo lists found only these two.
- **Three more task-store paths.** `GET /sessions/preflight/scope` (the plan-session scope check), `GET /agents` and `GET /health` (an hourly probe) are not in the default policy, which lists `/sessions` and `/sessions/*`. The pass 7 scan missed the first because the call builds its path from a variable. `GET /agents` was seen once; for an agent token it returns only the agent's own record, so allowing it is low risk.

Decision: roll forward. The two affected agents stay on the broker until the fix ships.

### Design

- **Marketplace repos on the git route.** Add the agent's configured marketplace repos as read-only entries: fetch only (`GET info/refs` for upload-pack and `POST git-upload-pack`), never push. Sources arrive as `owner/repo` or a GitHub URL; both normalize to the route's pattern, malformed entries are skipped, and the list is read when the route is generated. A repo already in the repo list keeps full access.
- **Task-store policy.** Allow the three paths as GET only, with no wildcard under `/sessions` or `/agents`.

### Tasks

| ID | Title | Repo | Branch | Deps | Cx / Model |
|----|-------|------|--------|------|-----------|
| credential-hiding-18.1 | fix: let the git route fetch the agent's marketplace repos read-only | agent | fix/credential-hiding-18-1-marketplace-git-routes | — | 3 / sonnet |
| credential-hiding-18.2 | fix: allow the plan scope check, the agent list and the health probe in the default task-store policy | agent | fix/credential-hiding-18-2-task-store-policy-paths | — | 2 / haiku |
| credential-hiding-18.3 | chore: bump the platform with the marketplace route and policy fixes | shipwright | chore/credential-hiding-18-3-platform-bump | 18.1, 18.2 @released | 2 / haiku |
| credential-hiding-18.4 | chore: bump the agent base tag with the marketplace route and policy fixes | specialists | chore/credential-hiding-18-4-base-tag-bump | 18.1, 18.2 @released | 1 / haiku |

Changes to earlier tasks:
- 3.4 also depends on 18.3 and 18.4, and adds a check that marketplace updates succeed on the two affected agents and the audit log shows no denied marketplace fetch, plan scope check, agent list or health probe.

### Dependency Map

```
18.1, 18.2 -(@released)-> 18.3, 18.4 -> 3.4 (HITL)
```

### Breaking Change Safety

Both fixes only allow more read access, with push still denied for marketplace-only repos. Safe to deploy standalone: yes. 18.3 and 18.4 only consume the release.

### Decision Log

- Roll forward rather than roll back the two affected agents: their cached plugins keep working, and rolling git back alone would break gh.
- Marketplace repos are read-only, so a marketplace entry never grants push.
- `GET /agents` is included: it sees only the calling agent for an agent token, so allowing it is low risk.
- The review-pass wrapper (pass 7 follow-up) is not part of this pass.

## Pass 10 — 2026-12-14 — specs none (verbal)

### Goal

A per-agent switch, off by default, that lets a brokered agent fetch public repos that are not on its repo list. Today the broker's git route refuses every unlisted repo, so git package installs, tool plugins that clone and reading open-source code fail.

### Design

**Proxy (`runtime/credential-broker*.ts`).** The git route policy gets an optional `publicFetch` flag. When set, an upload-pack request (`info/refs?service=git-upload-pack` and the upload-pack POST) for a repo outside the policy is forwarded with **no** `Authorization` header: no token lookup, and any client-supplied header stays stripped. Receive-pack is refused as today. Listed and fetch-only repos are unchanged and keep their credential. Redirects stay manual. The audit line marks an anonymous fetch.

Widening `paths`/`rules` with a wildcard is rejected as a design: it would attach the GitHub App token and open private repos the installation can see but the agent does not list.

**Setting (admin).** `Agent.publicRepoFetch` nullable boolean: null means follow the template, true/false is an override. Set only by a signed-in admin or an admin key; agent keys of every kind and platform.ops get 403. Audited. The generated git route carries `publicFetch: true` only when the effective value is true; hand-written routes cannot set it. An agent with no git route already reaches GitHub directly and is unaffected.

**Template.** `AgentTemplate.publicRepoFetch` nullable boolean. Effective value: agent override, else the specialty template, else the any-specialty template, else false. Template changes reach following agents. A detached agent keeps the value it had at detach; resetting to the template clears the override.

**Compatibility.** All additions. The policy is read without strict parsing, so an older runtime ignores `publicFetch` and keeps refusing (fails closed); 20.1 verifies this.

**Security note.** Fetching without a credential lets an agent send requests naming arbitrary public repos. Agents already have general internet access, so this adds little; pushes and private repos stay closed.

### Test reasoning

unit: policy matching (on/off, fetch/push), header handling, effective-value precedence. integration: real git clone and push through the broker against a fake upstream; admin API, template reconcile and audit against the real DB. No tests retired.

### Tasks

| Task | Title | Depends on | HITL |
|---|---|---|---|
| credential-hiding-20.1 | feat: let the git proxy fetch unlisted repos without a token | — | |
| credential-hiding-20.2 | feat: add an admin-only public repo fetch setting per agent | 20.1 | |
| credential-hiding-20.3 | feat: let agent templates set public repo fetch | 20.2 | |

### Dependency Map

```
credential-hiding-20.1 -> credential-hiding-20.2 -> credential-hiding-20.3
```

### Breaking Change Safety

All three add optional fields, nullable columns and new controls. Safe to deploy standalone: yes. No consumer pairing: the downstream lookup is not configured in this environment, and nothing is renamed or removed.

### Decision Log

- Switch is on/off for any public repo, not a list of owners (owner decision).
- Only the admin app or an admin key can change it, never the agent (owner decision).
- Included on agent templates; agents follow the template unless overridden or detached (owner decision).

### Withdrawn — 2026-12-15

Pass 10 was withdrawn. The git route serves only repos on the agent's list, plus read-only marketplace repos; an unlisted repo is refused whatever the route policy contains. The `publicFetch` flag shipped by 20.1 is removed by credential-hiding-21.1, and 20.2 and 20.3 are cancelled. A stored route that still carries the field loads, and the field has no effect.
