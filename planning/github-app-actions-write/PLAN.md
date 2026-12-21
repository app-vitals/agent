# Plan: github-app-actions-write

## Pass 1

Opt-in `actions: write` for agent GitHub Apps, so an agent can re-run workflow runs
(`POST /repos/{owner}/{repo}/actions/runs/{id}/rerun`, `rerun-failed-jobs`). Mirrors the
existing `githubAppWorkflows` setting. Planned from a verbal request; no spec file.

### Design

- The manifest keeps requesting `actions: read`. A new `githubAppActions` provisioning
  setting (template, off by default) switches it to `actions: write`.
- `agent-template-items.ts`: add `githubAppActions` to `TEMPLATE_PROVISIONING_SETTING_KEYS`
  (also the validation allowlist; unknown keys are a 422).
- `admin-ui-templates-pages.ts`: the "GitHub App permissions" card is a generic list of saved
  setting items plus one add form with a free-text key (placeholder `githubAppWorkflows`),
  not a toggle list. Add the label to `PROVISIONING_SETTING_LABELS` and turn the key field
  for the github-app group into a select over `TEMPLATE_PROVISIONING_SETTING_KEYS`, as
  `policy-settings` does with `POLICY_SETTING_KEYS`.
- `github-provisioning-service.ts`: resolve the setting like `resolveWorkflowsSetting`
  (detached agent, missing resolver or failure give false) and pass it to the manifest.
  The resolver dependency type (line ~169) also gains `githubAppActions?: boolean`.
- `github-app-provisioning-client.ts`: `buildAgentAppManifest` takes `actions?: boolean`;
  true gives `actions: "write"`. The `actions` permission type widens to `"read" | "write"`.
- `agent-template-coverage.ts`: update the `githubApps` line that names the setting.
- Docs in `app-vitals/agent` (`github-multi-org.md`, `agent-ops.md`, `agent-key-files.md`,
  `admin-service.md`). The `admin-service.md` `githubApps` row (line ~191) must match the
  new reason in `agent-template-coverage.ts` word for word, because
  `agent-template-coverage-docs.unit.test.ts` requires each excluded entry's name and
  reason on the same line.
  `github-multi-org.md` also lists what `actions: write` grants beyond re-run (cancel,
  `workflow_dispatch`, artifact and cache deletion).
- Existing Apps keep their permissions; an owner changes them on GitHub.
- Shipwright consumes the change through the `@app-vitals/agent-*` bump; its
  `docs/platform/*` copies arrive with that bump PR.

### Breaking change safety

Additive: a new optional manifest option and a new setting defaulting to off. Safe to deploy
standalone: yes (both tasks).

### Tasks

| Task | Repo | Depends on | HITL |
|------|------|------------|------|
| github-app-actions-write-1.1 | app-vitals/agent | none | |
| github-app-actions-write-2.1 | app-vitals/shipwright | 1.1@released | |

```
[START]
  └─ github-app-actions-write-1.1: agent setting + manifest + UI + docs
        └─ github-app-actions-write-2.1: shipwright dependency bump (needs 1.1@released)
```

### Decision Log

- Dependency edge: `@released` confirmed — recent app-vitals/agent tasks carry `releasedAt`
  (e.g. environments-structured-logging-agent-2026-W49, 2026-12-11).
- Home repo: app-vitals/agent (holds the code); shipwright is a target for the bump.
