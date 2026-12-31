# Contributing

Thanks for your interest. This document covers the conventions and the release process.

## Code of conduct

Be respectful and constructive.

## Conventions

### Commit style and PR titles

Use [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>[optional scope]: <description>
```

Allowed types: `feat`, `fix`, `perf`, `revert`, `docs`, `refactor`, `test`, `build`, `ci`, `chore`. Mark breaking changes with `!` after the type or a `BREAKING CHANGE:` footer; this is required when the breaking-change gate classifies the PR as breaking (see below).

Pull requests are squash-merged, so the PR title becomes the commit subject that semantic-release reads. The `pr-title-lint` workflow rejects titles that are not Conventional Commits.

### Tests land with the code

Tests ship in the same PR as the change, at the right layer:

- **unit** (`*.unit.test.ts`): pure logic, no I/O
- **integration** (`*.integration.test.ts`): real dependency behavior through injected doubles or a test database
- **smoke** (`*.smoke.test.ts`): endpoints exercised in-process, or image-level checks in CI
- **e2e** (`admin/e2e/`): browser flows through Playwright (`*.e2e.ts`, not picked up by `bun test`; CI runs them in the `admin e2e` job)

### Public API of `@app-vitals/agent-admin`

New public API goes through one of the curated entrypoints in `admin/src/entrypoints/` (`./boot`, `./ui`, `./auth`, `./services`, `./openapi`, `./testing`), never through a new file-level subpath. Each symbol is exported by exactly one entrypoint. Adding or removing an export means editing the entrypoint file and `admin/src/entrypoints/expected-surface.ts` together; `entrypoints.surface.unit.test.ts` fails when they disagree, so the public surface only changes on purpose. `./ui`, `./openapi`, `./auth` and `./testing` must stay free of the generated Prisma client (`entrypoints.isolation.unit.test.ts`).

### Breaking-change gate

Paths that form this repo's contract (Prisma schema and migrations, OpenAPI specs, and the exported TypeScript sources of `lib`, `runtime` and `admin/src`) are listed in `.shipwright/contract.json`. Three classifiers decide whether a change needs the pairing below:

- OpenAPI spec changes are classified with `oasdiff breaking --fail-on ERR` against the merge-base copy of the spec: a non-breaking change (including a brand-new spec) passes with no pairing, and a missing or failing oasdiff fails closed.
- Prisma migration .sql files changed since the merge base are linted with squawk (`squawk-cli` 2.77.0); only its breaking-change findings (dropped or renamed columns, tables and types, changed column types, new NOT NULL or required columns, dropped constraints or defaults, dropped NOT NULL, unique constraints; the list is `SQUAWK_BREAKING_RULES`), plus any `CREATE UNIQUE INDEX` outside a comment on a table the migration does not itself create (the SQL Prisma emits for `@unique`, which squawk does not flag), and any `UPDATE`, `DELETE` or `TRUNCATE` outside a comment (`ON DELETE` / `ON UPDATE` referential actions excepted, as is an unconditional `UPDATE "T" SET "new" = "other"` backfill of a column the same migration adds with `ADD COLUMN`), count, lock and style findings do not, and a missing or failing squawk fails closed. A Prisma schema change is covered when the same PR includes a migration in the same package (admin or chat); when it does not, the schema change has no classifier and needs the pairing like any other unclassified path.
- Workspace templates (`runtime/workspace/*.template`, `agent-types/<type>/templates/*`) are classified by the gate itself: deleting or renaming a template file, or removing a required `{{NAME}}` placeholder, is breaking and needs the pairing; any other edit (wording, a new placeholder, a new template) passes with no pairing, and a template unreadable at the merge base or head fails closed. `agent-types` is listed in `.shipwright/contract.json` for these templates; any other file under it has no classifier and needs the pairing.
- The exported TypeScript surface of `@app-vitals/agent-lib`, `agent-runtime` and `agent-admin` is classified with a pinned `@clerk/break-check` (0.6.0, API Extractor underneath, no AI reviewer). The gate emits declarations for the merge base and the PR head, snapshots the base, and compares the head against it. Additions and non-breaking changes (a new export, a new optional member) pass with no pairing; a breaking change (a new required parameter or member, a removed or renamed export) needs the pairing. Only subpaths whose declarations (or anything they import) differ between the two sides are compared, which keeps the gate fast. A subpath that exists only at the head is an addition and passes; removing or retargeting an exported subpath (TypeScript or not, e.g. a JSON token file or an asset pattern) is breaking. Non-TypeScript exports have no declaration surface: a change to the exported file itself is classified by its own contract path (OpenAPI, Prisma) or, with no classifier, needs the pairing. Under `lib`, `runtime` and `admin/src` only tests, fixtures, `test-support` and `.d.ts` files are ignored; workspace templates are classified separately (below), and any other file there (JSON tokens, assets, `runtime/Dockerfile`) is a contract change that needs the pairing. The one exception is `runtime/Dockerfile` when every changed line is a `FROM` or `COPY --from=` image reference whose name and tag are unchanged and only the `@sha256:` digest differs (a Renovate digest pin or refresh): that passes with no pairing. A new tag, an `ARG` version, an added or removed stage or any edit outside image references still needs the pairing, and a malformed digest or unreadable file fails closed. The generated `lib/admin-types.ts` (the `./admin-types` subpath of `lib`) is excluded from this snapshot: it is generated from `admin/openapi.platform.json`, so the OpenAPI classifier covers it (an additive spec change regenerates it without needing the pairing), and removing or retargeting the `./admin-types` export is still breaking. A declaration-emit error, a break-check error or a subpath break-check cannot snapshot fails closed. Accepted gap: exported `*Schema` constants are all Zod schemas whose inferred type text changes whenever a field is added, so the classifier acknowledges (downgrades) changes to them via break-check `acknowledgedChanges` (`<package>#*Schema`, one entry per package), and a name guard classifies removing or renaming a `*Schema` export as breaking; a field removal or kind change on a schema that is not wired into the OpenAPI spec is therefore not flagged by this classifier.
- Help catalogue anchors (`admin/src/admin-ui-help-catalogue.ts`) get an extra check: the `anchor` values of the merge-base and head files are compared, and an added anchor needs the pairing because a docs consumer needs a section for it, even though the exported type is unchanged. Summary-only and no changes pass; renamed or removed anchors are already breaking for the TypeScript classifier. A catalogue that cannot be read or parsed at either revision fails closed, and the output reports counts only.

The gate captures bounded stdout/stderr from every child it runs (git, tsc, prisma generate, break-check, oasdiff, squawk), kills a child after `BREAKING_CHANGE_CHILD_TIMEOUT_MS` milliseconds (default 900000), and prints elapsed seconds per phase plus a total on success and failure. A failed verdict prints the failing phase, exit status or signal, whether it timed out, the caught error message and the tail of the child output; URLs and the values of secret-looking env vars are redacted, and no repo names are printed.

Any other contract path has no classifier. A PR that changes one, or a breaking OpenAPI, migration or TypeScript change, fails the `gates` CI job until the change was planned: plan it via the shipwright plan-session so a task is linked to the PR, and every downstream consumer has a task depending on `<task id>@released`. When a PR changes several kinds of path, every classifier must be clean to skip the pairing. The check reports only how many downstream tasks are missing, never which repos. There is no override label. PRs that touch no contract path (test files under `lib`, `runtime` and `admin/src` do not count), and push events, are unaffected. Fork PRs receive no secrets, so if they change a contract path the gate fails closed; a maintainer re-runs it from a branch in this repository.

Major marker: a PR the gate classifies breaking (any classifier verdict `breaking`; merely unclassified paths do not count) must also carry a major marker, either `!` after the type in the PR title (`feat!: ...`, `feat(scope)!: ...`) or a `BREAKING CHANGE:` footer line in the PR body (`BREAKING-CHANGE:` also works). Without one the gate fails with a message naming the fix, alongside the pairing result; if the title or body input is unavailable it fails closed. Clean PRs are unaffected. Editing the title or body reruns CI.

### Reproduce the gate locally

`bun scripts/check-breaking-change-local.ts <pr-number | base..head>` runs the exported-TypeScript classifier (and the OpenAPI classifier when `oasdiff` is installed) against a PR or a revision range without checking anything out in your working tree. It prints the exports verdict, per-phase timing and the break report, and keeps the scratch directory, printing its path, so a failure can be inspected.

- **Base dependencies:** both sides share your working tree's `node_modules`, except when `bun.lock` differs between the merge base and head: then the base side runs `bun install --frozen-lockfile` in its scratch checkout (timed phase `install base`) and type-checks against those dependencies, so a dependency upgrade that breaks base source does not fail the gate. With an unchanged lockfile no install runs. An install failure, timeout or missing base lockfile fails closed at `install base`; a genuine type error in base source still fails at `emit base`.
- **Prisma clients:** the wrapper runs `db:generate` for `admin` and `chat` first. The generated clients are gitignored, and a stale `admin/prisma/client` makes the head `tsc` emit fail, which the gate reports as `failed`.
- **Check out the head first:** `db:generate` runs in your checkout and the head side uses its Prisma clients, so for a head that changes `admin/prisma/schema` or `chat/prisma/schema.prisma` the verdict is only faithful when your checkout is at that head. The wrapper warns (and continues) when your checkout's HEAD differs from the resolved head.
- **Runtime:** several minutes (declaration emit for both sides, then a pinned `npx @clerk/break-check`). Raise `BREAKING_CHANGE_CHILD_TIMEOUT_MS` if a child times out.
- **`BREAK_CHECK_ALL=1`:** snapshot every exported subpath instead of only the affected ones (much slower).
- **`oasdiff`:** needed for the OpenAPI surface. When it is not on `PATH` the wrapper prints a skip message and does not check OpenAPI; it never reports that surface as clean.

### Running integration and smoke locally

The integration and smoke layers need Postgres. CI uses a `postgres:18` service container (user `agent`, password `agent`, database `agent_admin_test`, port 5432); mirror that locally with a Postgres 18 install, driven by `pg_ctl`. The repo has no `mise.toml`, so install Postgres explicitly with `mise use -g postgres@18` (or your system package, e.g. `postgresql-18`, making sure its `bin/` with `initdb` and `pg_ctl` is on `PATH`):

```bash
mise use -g postgres@18                        # or install the system package
export PGDATA="$HOME/.pgdata-agent"            # scratch directory outside the repo
initdb -U agent --auth=trust "$PGDATA"         # once
pg_ctl -D "$PGDATA" -l "$PGDATA/pg.log" -o "-p 5432" start
createdb -h localhost -U agent agent_admin_test
createdb -h localhost -U agent shipwright_chat_test
```

Then export the variables the layers read (the same values as the `env:` block in `.github/workflows/ci.yml`):

```bash
export DATABASE_URL_ADMIN_TEST=postgres://agent:agent@localhost:5432/agent_admin_test
export DATABASE_URL_SHIPWRIGHT_ADMIN=postgres://agent:agent@localhost:5432/agent_admin_test
export DATABASE_URL_SHIPWRIGHT_CHAT=postgres://agent:agent@localhost:5432/shipwright_chat_test
```

Sync both schemas, as the CI jobs do, then run the layers:

```bash
bun install --frozen-lockfile
(cd admin && bunx prisma migrate deploy --schema=prisma/schema)
(cd chat && bunx prisma migrate deploy)
bunx playwright install chromium-headless-shell   # only for runtime/browser*.integration.test.ts
bun run test:integration
bun run test:smoke
```

Stop the server with `pg_ctl -D "$PGDATA" stop`. If port 5432 is taken, change `-p` and the port in the three URLs together.

### The import boundary

Everything in `runtime/`, `admin/`, `lib/` and `agent-types/` must resolve inside this repository. `bun run check:boundary` fails on any import that leaves it.

### Additive-only exports

Types, return shapes and dependency objects that `@app-vitals/agent-lib`, `agent-runtime` and `agent-admin` export to consumers only gain optional members. A new required member, a removed or renamed member, or a new required dependency is a breaking change, and the consumer (shipwright) must be migrated before the change lands here.

This rule is enforced, not just documented: the `gates` CI job runs `bun run check:breaking-change`, which compares the exported declarations of the three packages against the merge base. A PR that makes a breaking TypeScript or OpenAPI change, or changes any other path listed in `.shipwright/contract.json`, needs a linked task and a downstream `@released` task per consumer the conductor lists; additive changes pass on their own.

Exported types list their members in a named interface rather than with a `Pick`/`Omit` key list, so the classifier diffs real members. The `biome-plugins/forbid-pick-omit-lists.grit` Biome plugin (error severity, same non-test file set as `named-option-types.grit`) flags an exported type alias, or an exported interface `extends` clause, whose type arguments contain a string-literal type under `Pick` or `Omit`, also inside `Partial`/`Required` or an intersection. `Partial<NamedType>`, indexed access types and non-exported types pass. If a key list is genuinely unavoidable, exempt that declaration with a `// biome-ignore lint/plugin: <reason>` comment on the line above it, with a one-line reason.

Exported consts carry a declared type, since a const's declared type is its contract: an unannotated `export const A = 1` infers a narrow literal type that changes silently with the value. Annotate data consts with a wide type (`export const A: number = 1`, `export const B: readonly string[] = ["a"]`, or a named interface for object data). The `biome-plugins/forbid-literal-consts.grit` Biome plugin (error severity, same non-test file set as `named-option-types.grit`) flags an exported const with no type annotation whose initializer is a string, number, boolean or template literal, an array or object literal, or an `as const` / `satisfies` expression of one of those. Call initializers, annotated consts, non-exported consts and generated files pass. Keep a literal type only when another type is derived from the const (`typeof X[number]`), and exempt that declaration with a `// biome-ignore lint/plugin: <reason>` comment on the line above it, with a one-line reason.

## Semgrep scan

The `gates` CI job runs a Semgrep SAST scan with the public `p/default` ruleset. Registry rules are fetched at run time, so they are not version-pinned (the Semgrep version is). The full report, every finding at every severity, is uploaded as the SARIF artifact `semgrep-sarif`.

Test code is not scanned: `.semgrepignore` lists the skipped paths, for both the full scan and the pull-request comparison. It replaces Semgrep's default ignore list, so dependency and build-output paths are listed there too. The gitleaks secret scan does not read it.

A pull request fails when:

- it adds a high-severity finding (compared against its base with `--baseline-commit`), or
- an ignore comment that silences a finding has no rule id and reason. This check also fails a push.

To ignore a finding, put this comment on the line before the match or on a line of the match, with the full rule id (comma-separate several; use `#` in place of `//` in YAML and other `#`-comment files):

```ts
// nosemgrep: <rule-id> -- <reason>
```

To run the scan locally:

```bash
uvx semgrep@1.190.0 scan --config p/default --metrics=off
```

## Development workflow

1. Branch from `main`; never commit to `main` directly.
2. Run `bun run lint`, `bun run typecheck`, `bun run check:boundary` and `bun run test` (unit layer; also `test:integration` and `test:smoke` when your change touches them) before pushing. CI runs the layers as separate `unit`, `integration` and `smoke` jobs.
3. Open a PR with a Conventional Commit title.

A pre-commit hook (`.githooks/pre-commit`, enabled automatically by `bun install` via `core.hooksPath`) runs `biome lint` and `biome format` on staged files, then a `gitleaks` secret scan of the staged changes (using `.gitleaks.toml`; skipped with a notice if `gitleaks` is not installed). Bypass it in an emergency with `git commit --no-verify`; the `gates` CI job runs the same pinned, checksum-verified `gitleaks` scan with `.gitleaks.toml` over each pull request's commit range, so a bypassed or skipped hook is still caught.

Hook/CI parity: a pre-commit hook is a fast local subset of CI. Every check a hook runs must also run in CI (except the local-only gitleaks secret scan), so hooks fail only on a contributor's own change. For example, CI runs `bun run format:check` in the `gates` job to match the hook's `biome format`.

## Release process

Releases are driven by semantic-release through the `Release` workflow, on demand or automatically on merge to main.

1. Go to **Actions, Release** and click **Run workflow** (leave `tag` empty).
2. Run with `dry_run` set to `true` first to preview the next version and release notes.
3. Re-run with `dry_run` unchecked. semantic-release tags `vX.Y.Z`; the tag push publishes `@app-vitals/agent-lib`, `agent-runtime` and `agent-admin` to npm (Trusted Publishing, provenance on) and `ghcr.io/app-vitals/agent` and `agent-admin` images tagged `X.Y.Z`.
4. To re-run or dry-run a publish for an existing tag, run the workflow with `tag` set (and `dry_run` if previewing). Versions and image tags that already exist are skipped.
5. To rehearse the publish before any tag exists, run the workflow on your branch with `dry_run` set and `version` set to `X.Y.Z` (no `tag`). It checks out the dispatched commit, runs `npm publish --dry-run` and builds both images without logging in or pushing. A `version` dispatch without `dry_run` fails fast.
6. Automatic release: set the repo variable `AUTO_RELEASE` to `true` and every push to main waits for the `CI` check (it passes only when every CI job passes) for up to 25 minutes, then runs semantic-release. `feat` releases a minor; `fix`, `perf`, `refactor`, `build` and `revert` release a patch; a breaking change (`!` or a `BREAKING CHANGE` footer) releases a major. `docs`, `test`, `ci`, `style` and `chore` (including `chore(deps)`) produce no release, so docs refreshes do not restart pods. The rules are the `releaseRules` in `.releaserc.json`. A red, missing or timed-out check fails the run; the red build is the alert. Unset or clear the variable to turn it off.

Release notes live on the GitHub release; there is no committed changelog (main is protected, so semantic-release does not push commits).

Use generic names in plans, task text, branches, commits, PRs, code and test data. CI runs a private-terms check (`bun run check:private-terms`, list from a CI secret); it skips when no list is available, such as on fork PRs.
