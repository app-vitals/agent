# Entropy patrol

Open items, highest priority first.

- **stale_todo: TODO older than 90 days** — `TODO(CTT-cleanup)` was added 2026-07-06 (~147 days); either do the cleanup (drop top-level token field acceptance) or remove the marker (`admin/src/agent-cron-runs.ts`)
- **dead_exports: exports with no import sites** — about 268 exported symbols are referenced only inside their own file; unexport them or delete them (`scripts/signed-push.ts`, `admin/src/github-repo-refresher.ts`, `admin/src/github-sync.ts`, `scripts/consumer-smoke.ts`, `admin/src/github-enterprise-client.ts`)
- **tooling_pre_commit: no pre-commit hooks configured** — lint and format problems only surface in CI (repo root)
- **commented_out_blocks: runs of 5+ comment lines** — mostly explanatory prose, so check whether any is dead code (`admin/src/admin-ui-pages.ts`, `admin/src/admin-ui.ts`, `admin/src/openapi-schemas.ts`, `runtime/slack.ts`, `scripts/check-config-docs.ts`)
