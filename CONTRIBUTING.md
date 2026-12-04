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

Allowed types: `feat`, `fix`, `perf`, `revert`, `docs`, `refactor`, `test`, `build`, `ci`, `chore`. Mark breaking changes with `!` after the type or a `BREAKING CHANGE:` footer.

Pull requests are squash-merged, so the PR title becomes the commit subject that semantic-release reads. The `pr-title-lint` workflow rejects titles that are not Conventional Commits.

### Tests land with the code

Tests ship in the same PR as the change, at the right layer:

- **unit** (`*.unit.test.ts`): pure logic, no I/O
- **integration** (`*.integration.test.ts`): real dependency behavior through injected doubles or a test database
- **smoke** (`*.smoke.test.ts`): endpoints exercised in-process, or image-level checks in CI
- **e2e** (`admin/e2e/`): browser flows through Playwright (`*.e2e.ts`, not picked up by `bun test`; CI runs them in the `admin e2e` job)

### Breaking-change gate

Paths that form this repo's contract (Prisma schema and migrations, OpenAPI specs, generated types) are listed in `.shipwright/contract.json`. A PR that changes any of them fails the `gates` CI job until the change was planned: plan it via the shipwright plan-session so a task is linked to the PR, and every downstream consumer has a task depending on `<task id>@released`. The check reports only how many downstream tasks are missing, never which repos. There is no override label. PRs that touch no contract path, and push events, are unaffected. Fork PRs receive no secrets, so if they change a contract path the gate fails closed; a maintainer re-runs it from a branch in this repository.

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

The required `shipwright consumer compat` check (`scripts/consumer-compat.ts`) packs this PR's three packages, installs them into a scratch checkout of shipwright and runs four fast checks: `admin-gen` (regenerates shipwright's admin spec and types from the packed agent-admin), `typecheck` (shipwright's production and test code against them), `seed-dev-agent` and `migration-guard`. Additive changes pass. Removing or renaming something shipwright uses fails the typecheck where shipwright reads it. A missing-property typecheck error carries a hint: a required member was added that shipwright does not provide, so make it optional or update shipwright first. The check does not cover runtime behaviour changes with no type change, untyped access (raw SQL, hand-written fetches, env vars), or shipwright's full suite (e2e, chart and image checks). It is read-only toward shipwright: it edits only the throwaway checkout and never pushes, opens a PR or uses a credential.

## Development workflow

1. Branch from `main`; never commit to `main` directly.
2. Run `bun run lint`, `bun run typecheck`, `bun run check:boundary` and `bun run test` (unit layer; also `test:integration` and `test:smoke` when your change touches them) before pushing. CI runs the layers as separate `unit`, `integration` and `smoke` jobs.
3. Open a PR with a Conventional Commit title.

A pre-commit hook (`.githooks/pre-commit`, enabled automatically by `bun install` via `core.hooksPath`) runs `biome lint` and `biome format` on staged files. Bypass it in an emergency with `git commit --no-verify`.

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
