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
