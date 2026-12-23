# Plan: renovate-sweep-followups

Home repo: `app-vitals/agent` · Also targets: `app-vitals/shipwright` · Spec: `PRODUCT-SPEC.md` (spec 1)

## Pass 1 — 2026-12-23 — specs 1

### Design

**Hono v5 in the agent packages.** `admin/src/audit-context.ts` is the only `hono/bun` import (it uses `getConnInfo`); it moves to `@hono/bun`, which is added as a dependency of `admin`. `hono` moves from `^4.x` to `^5` in the root, `admin`, `chat` and `runtime` package.json files. The peer ranges of `@hono/zod-openapi` (`hono >=4.10.0`), `@hono/node-server` (`^4 || ^5`) and `@sentry/hono` (`^4.x || ^5`) already accept hono 5. The other hono subpaths in use (`hono/jwt`, `hono/cookie`, `hono/http-exception`, `hono/route`) are not in the v5 removed or moved list. Behaviour changes to verify with the existing suite: `c.json(undefined)` now throws, non-Error throws reach `onError`, `c.req.json()` is `unknown`, wildcard routing is normalised.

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
