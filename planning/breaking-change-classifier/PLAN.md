# Plan: breaking-change-classifier

## Pass 1 — 2026-12-05 — no registered spec (planned from a verbal description)

### Problem

`check:breaking-change` (the `gates` CI job) fires whenever a file listed in `.shipwright/contract.json` differs at all. Additive, obviously non-breaking changes therefore need a planned consumer task per downstream repo, which blocked multi-github-apps tasks 1.4 and 1.8. The goal is to flag breaking changes only. No opt-out, label or footer: that would sidestep the goal.

### Design

The gate keeps its shape (linked task plus a `@released` consumer task per downstream repo when a contract change is breaking) but decides "breaking" by classifying the diff between the merge base and the PR head, per contract surface:

| Surface | Tool | Task |
|---|---|---|
| OpenAPI specs (`admin/openapi.json`, `admin/openapi.platform.json`, `chat/openapi.json`) | oasdiff `breaking --fail-on ERR` | 1.1 |
| Prisma migrations (`admin/prisma/migrations`, `chat/prisma/migrations`) | squawk, allowlisted rules | 2.1 |
| Exported TypeScript surface of `lib`, `runtime`, `admin` | `@clerk/break-check` | 3.1 |

- A clean classification passes with no consumer pairing; any breaking result applies today's rule.
- Fail closed on any tool, lookup or build error, and for any contract path with no classifier.
- Output stays counts-only (public repo): never repo names, URLs or response bodies.
- `lib/admin-types.ts` stays listed in `contract.json` but is generated from `admin/openapi.platform.json` and already tied to it by the "Admin types drift gate". The gate maps it to the `admin/openapi.platform.json` classification (it is never classified on its own), so it stops triggering pairing by itself.
- Prisma schema files (`admin/prisma/schema`, `chat/prisma/schema.prisma`) stay in `contract.json` but are treated as derived from the migrations: only the migration diff is classified, and a schema-only change with no migration change classifies as non-breaking (the drift between schema and migrations is not this gate's concern). Under fail-closed, any other contract path with no classifier or mapping still blocks.
- The TypeScript surface of `lib`, `runtime` and `admin` has no entries in `contract.json`, so 3.1 runs break-check unconditionally in the gate whenever the PR touches those packages' source (a gate-internal path list, not a `contract.json` change), and fails closed on tool errors.
- `.shipwright/contract.json` keeps listing the contract surfaces (plan-session reads it to pair consumer tasks); only the blunt "touched means pairing" rule in the gate is retired, per surface as each classifier lands. Until 2.1 lands the Prisma paths stay on the old rule.

### Upfront investigation (so the tasks do not block)

- **oasdiff v1.42.0**: ships linux release binaries with `checksums.txt`. Run on the base/head `admin/openapi.platform.json` of the multi-github-apps PRs (#450, #460, #462) it reports 0 errors and 0 warnings (all info: optional properties, new endpoints, optional parameters). Negative controls: deleting an endpoint gives `api-path-removed-without-deprecation`; adding a required request field gives errors. oasdiff applies different rules to request and response schemas.
- **squawk-cli 2.74.0** (npm, linux x64/arm64 binaries): the default rule set is mostly lock/downtime and style rules (`require-lock-timeout`, `require-concurrent-index-creation`, `adding-foreign-key-constraint`, `prefer-robust-stmts`, `prefer-bigint-over-int`, `prefer-timestamp-tz`, ...) and flags even additive migrations. Use an allowlist of consumer-breaking rules, filtered from `--reporter json` output: `ban-drop-column`, `ban-drop-table`, `ban-drop-type`, `ban-drop-constraint`, `ban-drop-default`, `renaming-column`, `renaming-table`, `renaming-object`, `changing-column-type`, `adding-not-nullable-field`, `adding-required-field`, `disallowed-unique-constraint`. Verified by test SQL; nullable columns, NOT NULL with a default and DROP INDEX are not flagged. Run over all existing migrations it flags 13 of 73 in `admin` (all drops, renames, a type change, SET NOT NULL) and 0 of 5 in `chat`, with no false positives on recent additive migrations. An allowlist (not a denylist) keeps rules added in future squawk releases from blocking PRs.
- **`@clerk/break-check` 0.6.0** (pins API Extractor 7.58.7): needs built `.d.ts` and a declaration entrypoint. The workspace packages ship raw `.ts` through per-file subpath `exports` with no `types`/`main`/build, so a declaration-only `tsc` emit is needed (verified: 22, 69 and 211 declaration files for `lib`, `runtime`, `admin`). On `lib`, `break-check snapshot` plus `detect --fail-on-breaking --fail-on-skipped` reports an added required parameter as breaking (exit 1) and a new export as an addition. The AI reviewer only runs when an Anthropic key is set; the gate passes `--no-ai` on `detect` and never sets a key. `checkVersionBump` is false (releases are commit-prefix driven). Not yet run on `runtime` and `admin`; `admin` also exports JSON and Prisma files that break-check cannot snapshot (covered by oasdiff and squawk).
- No workflow on `main` currently typechecks consumers against new types (an earlier `consumer-compat` job is gone); 3.1 covers the exported TypeScript surface.

### Tasks

| Task | Title | Depends on | Complexity | Model | Cleanup |
|------|-------|------------|-----------|-------|---------|
| 1.1 | feat: classify OpenAPI contract changes with oasdiff in the breaking-change gate | none | 4 | sonnet | retires the blunt rule for the OpenAPI specs; `lib/admin-types.ts` stays in `contract.json` but is mapped to the `openapi.platform.json` classification |
| 2.1 | feat: classify Prisma migration changes with squawk in the breaking-change gate | 1.1 | 4 | sonnet | retires the blunt rule for Prisma: classifies the migration diff only; schema files are treated as derived from migrations |
| 3.1 | feat: classify exported TypeScript API changes with break-check in the breaking-change gate | 1.1 | 4 | sonnet | none (new coverage); runs break-check unconditionally on `lib`/`runtime`/`admin` source changes (not via `contract.json`); makes the additive-only docs rule enforced |

### Dependency Map

```
1.1 ──┬─ 2.1
      └─ 3.1
```

### Breaking Change Safety

None of the tasks touch a contract path or change an exported contract; they change the gate script, CI and docs. Safe to deploy standalone: yes for all three. No consumer pairing is needed.

### Decision Log

- Phase order: API first (the blocker), Prisma second, exported TypeScript third.
- No opt-out (label, footer or flag): it sidesteps the goal.
- `lib/admin-types.ts` stays in `contract.json` and is treated as derived from the spec (drift gate): mapped to the `openapi.platform.json` classification, not classified on its own.
- Prisma schema files stay in `contract.json` as derived from migrations; only migrations are classified (squawk lints migrations only).
- 3.1 triggers by running break-check unconditionally on package source changes, because those paths are not in `contract.json`.
- `contract.json` keeps its paths (plan-session pairing reads it); only the gate's blunt rule is retired per surface.
- A full squawk lint migration (timestamp and index rules and the like) is tracked separately by the owner and is out of scope. The Phase 2 rule list lives in one config object so widening it later is a one-line change.
- 2.1 and 3.1 both edit `scripts/check-breaking-change.ts` and the CI step; if run in parallel the second needs a rebase.
