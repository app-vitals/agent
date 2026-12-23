# Plan: hook-ci-parity

Session `hook-ci-parity`, home repo `app-vitals/agent`; one task lands in the plugin repo that defines the pre-commit standard.

## Pass 1 — 2026-12-09 — specs none (verbal)

### Design

**Principle.** A git hook is a fast local subset of CI, never the only enforcement: every check a hook runs must also run in CI, so drift cannot build up on the default branch and a hook fails only on a contributor's own change.

**What diverges today.** The pre-commit hook runs `biome lint --staged`, `biome format --staged` and a staged gitleaks scan. CI runs `bun run lint` (lint only) and no secret scan. Result: `biome format .` fails on 29 files on the default branch (about 22 hand-written TS files; `tsconfig.json`; the three generated OpenAPI specs; one recorded-fixture JSON; one machine-written state JSON), so anyone who edits one of them cannot commit; and the secret scan has no CI backstop. Both hooks were added by the entropy-patrol cron's `tooling_pre_commit` fix tasks, whose prescribed standard (in the plugin repo) never says hooks must be mirrored in CI.

**Tasks.**
1. 1.1 makes the default branch format-clean: run the formatter over the hand-written files and exclude machine-written files from Biome in `biome.json` (the generated specs, the recorded fixture JSON, the state JSON), because reformatting generated files only drifts again on the next regeneration. The edit touches contract paths (`lib`, `runtime`, `admin/src`) but only formatting, so the exported-TS classifier is expected to stay clean; the PR states the gate result.
2. 1.2 adds `format:check` (`biome format .`) to the `gates` job and a convention that every pre-commit check also runs in CI. Depends on 1.1 so CI is green when it lands.
3. 2.1 adds a secret scan to CI: the pinned gitleaks release, checksum-verified, with the repo's `.gitleaks.toml`, over each PR's commit range. No new secrets. It also removes the hook's "no CI job runs gitleaks" caveat.
4. 3.1 (plugin repo) makes the prescribed pre-commit standard require CI parity: update `PRE_COMMIT_STANDARD` and the entropy-fix skill text, plus the two tests that assert on them. Fix tasks then add the missing CI step whenever they add a hook.

**Test strategy.** No runtime change. 1.1 is verified by `biome format .` exiting 0 plus unchanged lint, typecheck and test results. 1.2 and 2.1 are verified by running the new commands locally against a deliberately bad temporary input (not committed). 3.1 updates the two existing plugin tests. Accepted gap: no automated test that the CI steps stay in sync with the hook.

### Dependency map

```
[START]
  ├─ 1.1: make the default branch format-clean
  │     └─ 1.2: enforce formatting in CI (needs 1.1)
  ├─ 2.1: run the secret scan in CI
  └─ 3.1: pre-commit standard requires CI parity (plugin repo)
```

HITL: none.

### Breaking Change Safety

1.1 changes formatting only in contract paths: no declaration changes, so the classifier is expected to be clean and no pairing is planned. If the PR's gate says otherwise, that is a finding to resolve on the PR. 1.2, 2.1 and 3.1 touch no contract path. Safe to deploy standalone: yes for each.

### Decision Log

- Exclude machine-written files from Biome instead of reformatting them: regeneration would reintroduce the drift, and fixture bytes should stay as recorded.
- Hook checks stay as they are; the fix is adding the missing CI checks, not removing hook checks.
- Other repos that received the same hooks from the same patrol are not audited here; the standard change in 3.1 covers new hooks.
