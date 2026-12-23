# Plan: admin-export-surface

Replace the `@app-vitals/agent-admin` file-level wildcard export with explicit, curated entrypoints so the
published surface is what we mean it to be, and internal modules can change without tripping the
breaking-change gate.

## Why

PR #662 (`credential-hiding-10.4`) widened `PLATFORM_CREDENTIAL_ROUTE_GROUPS` (`["api"]` -> `["api","git"]`) in
`admin/src/default-credential-routes.ts`. The gate correctly called it breaking and demanded downstream
consumer tasks, but nothing outside `app-vitals/agent` imports the symbol. It was public only because
`admin/package.json` has `"./*": "./src/*.ts"`, which publishes every one of the ~211 files in `admin/src`.

## Consumer call set (enumerated, per the safe-removal rule)

Consumers of `@app-vitals/agent-admin`, from the downstream-consumers lookup (`upstream=app-vitals/agent`):

- `app-vitals/shipwright` (bump branch `chore/platform-release`), pinned `1.196.3` in three package.json files
- `app-vitals/specialists` (bump branch `chore/agent-base-tag`): imports only the package root
- `app-vitals/vitals-os`: no imports (not a lookup consumer)

Shipwright's full use, every tracked file, TS/TSX imports plus Dockerfile `import.meta.resolve` checks:
48 subpaths, 119 distinct symbols, 64+ files under `admin/src`, plus `scripts/`, `admin/e2e`, `brand/`,
`site/brand`, `admin/prisma.config.ts`. Non-TS: `admin/Dockerfile` and `local/Dockerfile` run
`import.meta.resolve("@app-vitals/agent-admin/admin-boot")` and
`.../prisma/client/client.ts` and fail the image build if either stops resolving.

| subpath | symbols | files |
|---|---|---|
| admin-extension | 13 sym | 13 files |
| admin-ui | 9 sym | 9 files |
| prisma/client/client.ts | 9 sym | 13 files |
| admin-ui-pages | 7 sym | 3 files |
| admin-ui.fixtures | 6 sym | 16 files |
| caller-scope | 6 sym | 15 files |
| api-auth | 5 sym | 3 files |
| openapi-schemas | 4 sym | 5 files |
| agent-provisioner | 3 sym | 2 files |
| agents-api | 3 sym | 3 files |
| clock | 3 sym | 3 files |
| errors | 3 sym | 5 files |
| admin-ui-settings-layout | 3 sym | 1 files |
| tools-token-policy | 3 sym | 3 files |
| admin-boot-config | 3 sym | 2 files |
| platform-routes | 2 sym | 1 files |
| admin-ui-styles | 2 sym | 7 files |
| reconcile-open-work | 2 sym | 2 files |
| specialty-defaults | 2 sym | 2 files |
| platform-doc-route | 2 sym | 1 files |
| (root) | 2 sym | 2 files |
| prisma-client | 1 sym | 8 files |
| agent-cron-jobs | 1 sym | 6 files |
| google-auth-client | 1 sym | 1 files |
| agent-cron-runs | 1 sym | 3 files |
| agent-github-installations | 1 sym | 1 files |
| agent-members | 1 sym | 4 files |
| agents | 1 sym | 5 files |
| admin-ui-layout | 1 sym | 4 files |
| admin-ui-info-tip | 1 sym | 2 files |
| prisma-tx | 1 sym | 1 files |
| agent-tokens | 1 sym | 5 files |
| principal-lookup | 1 sym | 1 files |
| service-integration | 1 sym | 1 files |
| agent-envs | 1 sym | 1 files |
| agent-plugins | 1 sym | 1 files |
| api | 1 sym | 1 files |
| token-crypto | 1 sym | 1 files |
| admin-spec | 1 sym | 3 files |
| github-enterprise-api | 1 sym | 1 files |
| admin-boot | 1 sym | 1 files |
| agent-ask-config | 1 sym | 1 files |
| chat-credential-config | 1 sym | 1 files |
| cron-run-now-config | 1 sym | 1 files |
| pod-service-account-config | 1 sym | 1 files |
| repo-access-config | 1 sym | 1 files |
| brand-tokens.json | 1 sym | 1 files |
| theme-tokens.json | 1 sym | 1 files |

(`brand-tokens.json` / `theme-tokens.json`, `openapi.platform.json`, `package.json`, `prisma/client/*` stay explicit entries.)

## Design

Six curated entrypoint files under `admin/src/entrypoints/`, each re-exporting only the symbols in the table above
that belong to its area; `package.json` `exports` maps `./boot`, `./ui`, `./auth`, `./services`, `./openapi`,
`./testing` to them.

- `./boot`: `startAdmin`, boot config and config parsers, platform routes and doc route, admin-extension, provisioner, service-integration, specialty-defaults, reconcile-open-work, github/google clients
- `./ui`: admin-ui, pages, layout, styles, info-tip, settings-layout
- `./auth`: caller-scope, api-auth, tools-token-policy, token-crypto, errors, principal-lookup
- `./services`: agents, agent-tokens, members, cron jobs/runs, envs, plugins, installations, clock, prisma-client, prisma-tx
- `./openapi`: openapi-schemas, admin-spec, agents-api
- `./testing`: admin-ui.fixtures and the test-support helpers

Sequence is add -> migrate -> remove:

1. agent: add the entrypoints and a surface-drift test; keep the wildcard (additive, passes the gate).
2. shipwright: bump the pin to the release containing step 1 and move every import to the entrypoints.
3. agent: drop the wildcard and the file-level subpaths (breaking removal; the gate requires one downstream task per consumer, below).
4. consumers adopt the narrowing release.

## Tasks

| Task | Repo | Title | Depends on |
|---|---|---|---|
| admin-export-surface-1.1 | agent | feat: add explicit admin entrypoints and a surface drift test | — |
| admin-export-surface-2.1 | shipwright | refactor: import admin from the new entrypoints in admin/src | 1.1@released |
| admin-export-surface-2.2 | shipwright | refactor: move scripts, e2e, brand and Docker resolves to the new admin entrypoints | 2.1 |
| admin-export-surface-3.1 | agent | refactor: drop the admin wildcard and file-level subpaths | 2.1, 2.2 |
| admin-export-surface-3.2 | shipwright | chore: adopt the admin export narrowing | 3.1@released |
| admin-export-surface-3.3 | specialists | chore: adopt the admin export narrowing | 3.1@released |

```
1.1 (agent, additive)
  └─ 2.1 (shipwright admin/src, bumps pin)
        └─ 2.2 (shipwright scripts/e2e/brand/Docker)
              └─ 3.1 (agent, breaking removal)
                    ├─ 3.2 (shipwright adopt; branch chore/platform-release)
                    └─ 3.3 (specialists adopt; branch chore/agent-base-tag)
```

Breaking Change Safety: 1.1 safe standalone (additive). 2.x safe standalone (consumer-side only, uses the
released entrypoints). 3.1 is breaking by design; the gate needs a task per consumer depending on `3.1@released`
(3.2 and 3.3, branches taken from the consumer lookup, not invented). 3.2/3.3 are the adopt step.

## Decision Log

- Entrypoint granularity: six entrypoints by area (chosen by Dan over a single barrel or per-file entrypoints).
- Gate patch: not taken; narrowing the surface removes the false-alarm class at the source.
- `@released` gating: `3.1` depends on shipwright tasks 2.1/2.2 with plain edges: no task in `app-vitals/shipwright`
  carries a `releasedAt` in the task store, so the `@released` gate could not be confirmed reachable. Shipwright pins
  the published version, so merging 2.1/2.2 is sufficient before the agent removal ships.
- 1.1 -> 2.1 uses `@released` (agent tasks reach `released`, confirmed).
- Shipwright has no contract of its own (confirmed by Dan), so 2.x need no downstream pairing.
- 3.2 shares the consumer bump branch `chore/platform-release` with other bump tasks; the bundle gate holds that PR until
  every sibling on the branch reaches `pr_open`.

## Pass 2 — 2026-12-10 — decouple the admin UI/API graph from the generated Prisma client

Trigger: 1.1 stopped at AC4. `./ui` and `./openapi` transitively load the generated Prisma client, so the
entrypoints cannot meet "no connection wrapper / pg driver at import time".

### Findings (runtime module graph, `bun build --metafile`)

- `openapi-schemas`: 135 modules, no `prisma/client`. Already clean.
- `admin-ui`, `admin-spec`, `agents-api`: the only runtime importer of `prisma/client/client.ts` is
  `admin/src/agent-mcp-servers.ts`, through one value use, `Prisma.DbNull` (line ~516). Every other use is type-only.
- `admin-ui.ts`, `agents-api.ts` and `admin-ui-mcp-servers.ts` use only `MASKED_CREDENTIAL` and
  `serializeAgentMcpServer` at runtime; `AgentMcpServerService` is type-only there.
- 1.1 counted 112 symbols against the plan's 119 (admin-boot-config drift). The drift test enumerates the real set;
  119 was stale. 1.1 should be redirected to say so.

### Design

Split `agent-mcp-servers.ts` along the DB boundary.

- New `admin/src/agent-mcp-server-contract.ts`: transport constants, input/view/wire/resolved types,
  `MASKED_CREDENTIAL`, `validateMcpServerInput`, `toAgentMcpServerView`, `serializeAgentMcpServer`. No Prisma import.
  Same pattern as the existing pure `mcp-builtin-slack.ts`.
- `agent-mcp-servers.ts` keeps `AgentMcpServerService` and its idiomatic `Prisma.DbNull`.
- Importers move to the right file directly. No re-exports from the service file (they would keep Prisma in the graph).
- Rejected: injecting a null sentinel into the service (odd constructor API, ~27 test call-site changes), and a
  dynamic `import()` (static graph still lists the client; hides the dependency).

### Tasks

| Task | Repo | Title | Depends on |
|---|---|---|---|
| admin-export-surface-4.1 | agent | refactor: split MCP server contract from the Prisma-backed service | — |

Safe to deploy standalone: yes (pure move, no behavior change, no public removal; the wildcard export still serves
every old path until 3.1).

1.1 is blocked, so it is left unchanged. After 4.1 merges, redirect 1.1 (symbol-count note, reuse of branch commit
`b0b32337` if it still exists) and retry it.

### Decision Log

- Split the module rather than inject or lazily import `DbNull`: Dan asked for the long-term fix that a new reader
  would expect; the UI should not import a DB service module.

## Pass 3 — 2026-12-10 — downstream consumer tasks for 4.1

4.1 moves exported symbols out of `./agent-mcp-servers`, a published subpath while the wildcard export exists. The
breaking-change gate classifies that as breaking and requires one downstream task per consumer, linked to the PR and
depending on 4.1 `@released`. Verified: no consumer imports a moved symbol (shipwright, specialists, vitals-os
grepped), so the break is a gate false positive, but the gate cannot know that.

Dan chose consumer tasks over a temporary re-export shim or a gate patch. 4.1 keeps "no re-exports".

Consumers and branches come from the downstream-consumers lookup (`upstream=app-vitals/agent`):
`app-vitals/shipwright` on `chore/platform-release`, `app-vitals/specialists` on `chore/agent-base-tag`.

### Tasks

| Task | Repo | Title | Depends on |
|---|---|---|---|
| admin-export-surface-5.1 | shipwright | chore: adopt the admin MCP contract split | 4.1@released |
| admin-export-surface-5.2 | specialists | chore: adopt the admin MCP contract split | 4.1@released |

Each bumps the `@app-vitals/agent-admin` pin to the release containing 4.1 and confirms no import of the moved
symbols. Safe to deploy standalone: yes. Both share a bump branch with 3.2 / 3.3, so the bundle gate holds those PRs
until every sibling reaches `pr_open`; same-branch tasks serialize automatically.

### Decision Log

- Consumer tasks over a re-export shim: Dan's call; keeps 4.1 a clean move and the gate satisfied as designed.
- `@released` gate on `4.1` is safe: agent tasks reach `released` (confirmed in pass 1).
