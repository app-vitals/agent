# Entropy patrol

Open items, highest priority first.

- **stale_todo: TODO older than 90 days** — `TODO(CTT-cleanup)` was added 2026-07-06 (~160 days); either do the cleanup (drop top-level token field acceptance) or remove the marker (`admin/src/agent-cron-runs.ts`)
- **dead_exports: exports with no import sites** — hundreds of exported symbols are referenced only inside their own file; unexport them or delete them (`admin/src/kubernetes-client.ts`, `admin/src/admin-ui-pages.ts`, `scripts/check-breaking-change-exports.ts`, `admin/src/agent-github-apps.ts`, `admin/src/mcp-oauth-flow.ts`)
- **commented_out_blocks: runs of 5+ comment lines** — mostly explanatory prose, so check whether any is dead code (`admin/src/admin-ui-pages.ts`, `admin/src/admin-ui.ts`, `admin/src/openapi-schemas.ts`, `runtime/slack.ts`, `scripts/check-config-docs.ts`)
