# CLAUDE.md

Guidance for AI coding agents working in this repository.

## Layout

- `runtime/` (`@app-vitals/agent-runtime`): the agent process. `runtime/entrypoint-main.ts` is the container entrypoint; it runs the startup sequence and spawns `index.ts`.
- `admin/` (`@app-vitals/agent-admin`): admin API and UI. `admin/src/main.ts` is its composition root.
- `chat/` (`@app-vitals/agent-chat`, private package): the chat service (Postgres-backed Thread/Message store + scoped tokens). Imported from shipwright `chat/`; `bun run db:generate` in `chat/` creates its Prisma client. Published as the `ghcr.io/app-vitals/agent-chat` image on release (`chat/Dockerfile`, platform semver tag).
- `lib/` (`@app-vitals/agent-lib`): shared modules; each is exported from `lib/package.json`.
- `agent-types/`: workspace templates for the built-in specialist type (the type record itself is `lib/specialist-type.ts`).
- `index.ts`: the agent server composition root (`startAgent([])`).

## Commands

```bash
bun install
bun run lint            # bunx biome lint .
bun run typecheck       # tsc --noEmit
bun run check:boundary  # import-boundary gate + coding-vs-platform gate (scripts/coding-boundary-allowlist.txt may only shrink)
bun run check:config-docs  # every runtime/admin env var documented
bun run check:deps      # published packages declare every third-party import
bun run check:breaking-change  # CI gate: a PR touching a path in .shipwright/contract.json needs a linked task and a downstream @released task per conductor-listed consumer; OpenAPI spec changes are classified with oasdiff against the merge base, Prisma migrations with squawk, and the exported TS surface of lib/runtime/admin (not the generated `lib/admin-types.ts`, which the OpenAPI classifier covers) with a pinned break-check against the merge base, and only breaking ones need pairing; output is counts only, never repo names
bun run check:private-terms  # CI check: fails if a term from the PRIVATE_TERMS secret appears in tracked files, commits, branch or PR text; skips (passes) with no list
bun run test            # unit layer only (bun test); also test:integration and test:smoke
bun test path/to/file.unit.test.ts   # single file (integration/smoke files need --config=bunfig.<layer>.toml)
```

`bun test --filter` is not a real flag; pass file paths.

Post-release consumer smoke (`.github/workflows/consumer-smoke.yml`, a reusable workflow called from `release.yml` after a non-dry-run publish, or dispatched manually with a version): `bun scripts/consumer-smoke.ts --version X.Y.Z` installs the published packages in a scratch dir and imports every `exports` entry; `--pack` uses locally packed tarballs instead (no release needed, skips the docker boot checks).

## Conventions

- Conventional Commits for commits and PR titles (squash merge; semantic-release reads the title).
- Tests land with the code: `*.unit.test.ts`, `*.integration.test.ts`, `*.smoke.test.ts`.
- Imports must stay inside this repository. Use `@app-vitals/agent-runtime/*`, `@app-vitals/agent-lib/*` and `@app-vitals/agent-admin` for cross-package imports.
- The generated Prisma client (`admin/prisma/client`) is never committed; `bunx prisma generate --schema=prisma/schema` in `admin/` creates it.
- `runtime/Dockerfile` keeps the module-resolution guard (a `bun build` over every runtime source file) and the base-image contract (`/opt/shipwright/marketplaces/`, `installPlugins()`, the entrypoint path). Change them only together with `runtime/base-image-contract.smoke.test.ts`.
- Types, return shapes and dependency objects that `@app-vitals/agent-*` exports to consumers (shipwright) are additive-only: they may gain optional members. A new required member, a removed or renamed member, or a new required dependency is a breaking change; migrate the consumer first, then change the export. The breaking-change gate below enforces this: its TypeScript classifier flags breaking exported-surface changes and requires the downstream-task pairing; see CONTRIBUTING.md.
- Breaking-change gate (`scripts/check-breaking-change.ts`, run by the `gates` CI job): a PR that changes a path listed in `.shipwright/contract.json` (`paths`: files or directories) must be linked to a task, and every downstream consumer returned by the configured lookup (`DOWNSTREAM_CONSUMERS_URL`) must have a task depending on `<task id>@released`. OpenAPI specs (`admin/openapi.json`, `admin/openapi.platform.json`, `chat/openapi.json`) are first classified with `oasdiff breaking --fail-on ERR` against the merge-base copy: a non-breaking change passes with no pairing, a breaking one needs the pairing, and a missing or failing oasdiff fails closed. Prisma migrations (`admin/prisma/migrations`, `chat/prisma/migrations`) are classified with squawk (`squawk-cli` 2.74.0, `--reporter json`) on the migration .sql files changed since the merge base: only findings for the breaking-change rules in `SQUAWK_BREAKING_RULES` (drops, renames, type changes, new NOT NULL or required columns, dropped NOT NULL, unique constraints), plus any `CREATE UNIQUE INDEX` on a table the migration does not itself create (checked directly, comments ignored, because squawk does not flag it), need the pairing, lock and style findings are ignored, and a missing or failing squawk fails closed. squawk runs with a pinned empty `--config` (a repo `.squawk.toml` is never read), and a changed migration containing a `squawk-ignore` comment fails closed. A Prisma schema change (`admin/prisma/schema`, `chat/prisma/schema.prisma`) is classified by a migration in the same package; without one it is treated as unclassified and needs the pairing. The exported TypeScript surface of `lib`, `runtime` and `admin/src` is classified by `scripts/check-breaking-change-exports.ts`: declarations are emitted (declaration-only tsc) for the merge base and head, then a pinned `@clerk/break-check@0.6.0` snapshots the base and detects against it (`--fail-on-breaking --fail-on-skipped --no-ai`, no Anthropic key in its env); additions and non-breaking changes pass, breaking ones (including removing or retargeting any exported subpath, TypeScript or not) need the pairing, other non-test files under those dirs (JSON tokens, assets, `runtime/Dockerfile`) are unclassified and need the pairing, and emit/break-check errors or skipped subpaths fail closed The generated `lib/admin-types.ts` (the `./admin-types` subpath of `lib`) is excluded from that snapshot and is not a classifier input: it is generated from `admin/openapi.platform.json`, so the OpenAPI classifier covers it, while removing or retargeting the `./admin-types` export stays breaking. (`BREAK_CHECK_ALL=1` compares every subpath instead of only the affected ones). The help catalogue (`admin/src/admin-ui-help-catalogue.ts`) is additionally checked for added `anchor` values against the merge base: an added anchor needs the pairing (a docs consumer needs a section for it), summary-only or no changes do not, renames and removals are already breaking for the TypeScript classifier, and an unreadable or unparseable catalogue at either revision fails closed. Every classifier must be clean to skip pairing. Paths with no classifier at all still require pairing whenever touched. Plan sessions pair every breaking contract change with those downstream tasks through the same lookup, so the downstream work is queued before the change merges. Add a new contract path to `.shipwright/contract.json`; output reports counts only, never consumer names. See CONTRIBUTING.md.
- Exported option bags are named interfaces, not inline object types: write `export function f(opts: FOptions)`, not `export function f(opts: { a: number })`. The breaking-change classifier diffs the members of a named type one by one, but treats an inline parameter type as a single unit, so a changed member is reported coarsely. The `biome-plugins/named-option-types.grit` Biome plugin (registered in `biome.json` for non-test sources; tests, fixtures, test-support and e2e are excluded) warns on a parameter annotated directly with an inline object type (not one nested in another type, such as `Array<{ a: number }>`) in an exported function: a function declaration, a default export, or an arrow or function expression assigned to an exported const, with or without a return type, type parameters or `async`. It is at warning severity, so existing sites do not fail `bun run lint`; fix them when touching the function.
- Never hand-edit version fields (the release tag stamps them at publish time); releases are automated.

## Writing guidance: keep private terms out

Plans (including `planning/`), task text, branches, commits, PRs, code and test data use generic names. Keep sensitive terms out of branch names, commit subjects and PR titles/bodies **before pushing**: checkout and other CI steps print them in a log anyone signed in to GitHub can read. Tests use made-up terms only. The `check:private-terms` step in the `gates` CI job (`scripts/check-private-terms.ts`) fails on any term from the `PRIVATE_TERMS` secret (one per line, never committed) and never prints the term; it is a backstop, not a substitute for this discipline.
