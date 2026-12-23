# Plan: renovate-sweep-followups

Home repo: `app-vitals/agent` · Also targets: `app-vitals/shipwright` · Spec: `PRODUCT-SPEC.md` (spec 1)

## Pass 1 — 2026-12-23 — specs 1

### Design

**Hono v5 in the agent packages.** `admin/src/audit-context.ts` is the only `hono/bun` import (it uses `getConnInfo`); it moves to `@hono/bun`, which is added as a dependency of `admin`. `hono` moves from `^4.x` to `^5` in the root, `admin`, `chat` and `runtime` package.json files. The peer ranges of `@hono/zod-openapi` (`hono >=4.10.0`), `@hono/node-server` (`^4 || ^5`) and `@sentry/hono` (`^4.x || ^5`) already accept hono 5. The other hono subpaths in use are `hono/jwt`, `hono/cookie`, `hono/http-exception`, `hono/route` and the deep internal paths `hono/utils/jwt/jws` and `hono/utils/jwt/jwt` (imported by `admin/src/oidc-id-token.ts`). Internal `utils/*` paths are the likeliest to move in a major, so the task confirms every one of them resolves under hono 5 (typecheck plus the existing suite) before relying on them, and repoints or replaces any that do not. The root `package.json` pins `overrides.hono` (`^4.13.23`) and `overrides.@hono/node-server` (`^2.0.12`); the task updates or removes the hono override so the workspace actually resolves hono 5, and re-checks the `@hono/node-server` override against hono 5. Behaviour changes to verify with the existing suite: `c.json(undefined)` now throws, non-Error throws reach `onError`, `c.req.json()` is `unknown`, wildcard routing is normalised.

**Contract pairing.** `admin/src`, `admin/package.json` and `runtime/package.json` are contract paths, so the change needs a linked task and a downstream task per consumer returned by the lookup, each gated on `1.1@released`. Consumers: shipwright (branch `chore/platform-release`, an unbundled branch) and one other repo (its bump branch comes from the lookup). The shipwright task also carries the playwright pin: agent merged playwright 1.65.2 into the runtime, and shipwright's `agent/package.json` pin (guarded by `agent-playwright-pin.content.test.ts`) must follow. It supersedes the open Renovate hono v5 PR there.

**Gate classification for digest pins.** `scripts/check-breaking-change.ts` leaves `runtime/Dockerfile` unclassified on purpose, because it carries the base-image contract. Add a classifier that treats a change as non-breaking only when every changed line is an image reference whose name and tag are unchanged and only the `@sha256:` digest differs (the shape of a Renovate pin or digest refresh). Any other change (a new tag, an ARG version, a new stage, edits outside image references) stays unclassified and needs pairing. Fail closed on anything it cannot parse.

### Tasks

| ID | Repo | Title | Deps | Model |
|---|---|---|---|---|
| renovate-sweep-followups-1.1 | app-vitals/agent | feat: move agent packages to hono v5 and import getConnInfo from @hono/bun | — | sonnet |
| renovate-sweep-followups-1.2 | app-vitals/shipwright | chore: adopt the agent release with hono v5 and the playwright 1.65.2 pin | 1.1@released | sonnet |
| renovate-sweep-followups-1.3 | second consumer | chore: adopt the agent release with hono v5 | 1.1@released | haiku |
| renovate-sweep-followups-2.1 | app-vitals/agent | ci: classify runtime/Dockerfile digest-only pins as non-breaking in the breaking-change gate | — | sonnet |

### Dependency Map

```
[START]
  ├─ renovate-sweep-followups-1.1 (no deps)
  │     ├─ renovate-sweep-followups-1.2 (needs 1.1 @released)
  │     └─ renovate-sweep-followups-1.3 (needs 1.1 @released)
  └─ renovate-sweep-followups-2.1 (no deps)
```

The `@released` gate was verified: tasks in the agent repo reach `releasedAt` in the task store.

### Breaking Change Safety

- 1.1 changes the `hono` dependency range of published packages from v4 to v5, which forces consumers onto v5 and Node 22.12 or later for any tooling that runs on Node. Consumers adopt it through the paired tasks after the release, so no consumer is broken before it can migrate. The breaking-change gate decides whether the PR title needs a major marker (`!`) or a `BREAKING CHANGE:` footer; the task follows its message.
- 2.1 only widens what the gate accepts without pairing; it classifies narrowly and fails closed.

### Decision Log

- Node version in CI: left unchanged. Node 22 only runs the pinned break-check tool (needs 22.13 or later); tests and the app run on bun.
- Task 1.3 is written generically; its target repo and bump branch come from the downstream lookup.

## Pass 2 — 2026-12-23 — specs 2

### Design

**Approach.** Add a pull-request mode to `.github/workflows/mirror-images.yml` and `mirror/sync.ts` that copies each manifest entry **by digest only**, never retagging the live mirror tag, and runs only for PRs from the dependency bot. The `main` push and nightly runs stay exactly as they are and remain the only path that moves tags.

**Why by digest.** `sync.ts` copies `source@digest` to `mirror/<path>:<tag>` and preserves the manifest-list digest. CI and consumers pin the digest, so a PR only needs the digest to exist in the mirror. In PR mode the copy goes to a digest reference (or a throwaway `pr-<n>` tag that is not used by any consumer), so the live tag (for example `postgres:18`) is untouched until the merged change reaches `main`. A manual dispatch on 2026-12-23 moved a live tag before merge; this removes the need for that.

**Guards.**
- Trigger: `pull_request` on `mirror/images.json` only, and the job runs only when the PR author is the dependency bot and the head branch is in the same repository (no fork PRs).
- Sources: unchanged. `destinationFor` already rejects anything that is not `docker.io/...`, and the digest is verified after copy by the existing `Copy and verify` step.
- Only entries whose digest differs from `origin/main`'s manifest are copied in PR mode, so a PR cannot republish unrelated images.
- Permissions: the PR job keeps `packages: write` and `contents: read` and nothing else; the existing `concurrency` group serialises it with the `main` run.
- Order: the image-pulling CI jobs must start after the mirror job finishes (a `needs:` edge or a shared required check), so CI never races the copy.

**Open risk to check during the task.** GITHUB_TOKEN for a bot-authored same-repo PR must be allowed `packages: write`; if the repo or org setting blocks it, the task falls back to a `workflow_run`-style trigger and records that in the PR.

### Tasks

| ID | Repo | Title | Deps | Model |
|---|---|---|---|---|
| renovate-sweep-followups-3.1 | app-vitals/shipwright | ci: sync mirrored image digests for dependency-bot PRs without moving live tags | — | sonnet |

### Dependency Map

```
renovate-sweep-followups-3.1 (no deps)
```

### Breaking Change Safety

`mirror-images.yml` and `mirror/sync.ts` are not contract paths. The `main` and nightly behaviour is unchanged, so consumers are unaffected. Safe to deploy standalone: yes.

### Decision Log

- Added as pass 2 of this session rather than a new session: same origin (the Renovate sweep) and the plan lock, docs branch and plan PR are already in place.
- Task id continues at milestone 3, per the existing id stem.

## Pass 3 — 2026-12-23 — specs 3

### Design

**Approach.** In `scripts/check-breaking-change-exports.ts` the base and head checkouts both symlink the working tree's `node_modules` (see the dependency-linking helper near the checkout code). That is correct only while the lockfile is identical on both sides. When `bun.lock` differs between the merge base and head, install the base revision's dependencies into the scratch base checkout (frozen lockfile) and link that `node_modules` for the base side only; when the lockfile is unchanged, keep today's shared symlinks, so the common path costs nothing extra.

**Base declRoot linking.** The dependency is also linked into each side's declaration root by `linkIntoDecl` (called from `writeSide`), and `snapshot` runs `break-check` with the base `declRoot` as cwd. Give `linkIntoDecl` a side parameter so the base `declRoot` links the base `node_modules` and the head `declRoot` links the head's; otherwise `snapshot` would still resolve the head's dependencies and could fail closed. This also revisits the "third-party: identical node_modules on both sides" assumption in the specifier-resolution code (near line 510): it holds only when the lockfile is unchanged, so update that comment and check no classification logic relies on it for the changed-lockfile path.

**Why not tolerate unresolved modules.** Treating third-party TS2307 errors on the base as non-fatal would let the base emit succeed with `any` for the missing types, but it would silently hide real base breakage and change classification results; installing the base dependencies keeps the comparison exact. If installing base dependencies proves too slow or flaky in CI, the task falls back to the tolerant approach only for module-not-found errors on non-relative specifiers, and records that in the PR.

**Guards.** Install failure, timeout or a missing lockfile fails closed with a phase name in the existing diagnostics; the emit-error path is otherwise unchanged. The new phase is timed like the others. Success criterion: with a lockfile-changing dependency bump fixture, both "emit base" and `snapshot` pass (no module-not-found from either), and the unchanged-lockfile path is byte-identical to today.

### Tasks

| ID | Repo | Title | Deps | Model |
|---|---|---|---|---|
| renovate-sweep-followups-4.1 | app-vitals/agent | fix: build the base side of the exports classifier with the base dependencies when the lockfile changed | — | sonnet |

### Dependency Map

```
renovate-sweep-followups-4.1 (no deps)
```

### Breaking Change Safety

`scripts/` is not a contract path, so the PR itself needs no pairing. It widens what the gate can classify and keeps fail-closed behaviour. Safe to deploy standalone: yes.

### Decision Log

- Added as pass 3: it comes from the hono v5 PR needing an admin merge because of this gap, and shares the session's plan and docs trail.
- The lockfile-change condition is the default; the tolerant-resolution fallback is allowed only with a recorded reason.
