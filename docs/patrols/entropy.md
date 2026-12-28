# Entropy patrol

Open items, highest priority first.

- **Access-control pattern checks: hits awaiting review** — `default-deny-routes`, `constant-time-secrets`, `authz-in-service` and `least-privilege-tokens` have no baseline yet and their matches are unreviewed, not confirmed defects (run the plugin pattern check for locations)
- **stale_todo: TODO older than 90 days** — `TODO(CTT-cleanup)` was added 2026-07-06; either stop accepting the top-level token field or remove the marker (`admin/src/agent-cron-runs.ts`)
- **dead_exports: exports with no import sites** — used only in their own file; `ClaudeTimeoutReason` is kept for the breaking-change gate, so check that before changing it (`chat/src/prisma-client.ts`, `runtime/agent-run/types.ts`)
- **todo_fixme_hack: TODO comments** — the same `TODO(CTT-cleanup)` as above (`admin/src/agent-cron-runs.ts`)
- **undocumented_exports: exported functions, classes and interfaces with no JSDoc** — readers have to open the body to learn the contract (`admin/src/admin-ui-pages.ts`, `admin/src/kubernetes-client.ts`, `admin/src/admin-ui-agent-configured.ts`, `admin/src/http-chat-client.ts`, `admin/src/github-repo-refresher.ts`)
