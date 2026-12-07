# Plan: fix-agent-main-audit-route-sweep

## Pass 1 — 2026-12-07 — no spec (incident fix)

### Root cause
`main` has failed CI since 2026-12-07 18:58Z (c6d7cab, #585). #585 added
`POST /agents/:id/credential-routes`, `PATCH .../:routeId` and
`DELETE .../:routeId`. Its CI ran before the audit route sweep (#586) reached
`main`; it merged without those routes in the audit action map, so
`admin/src/audit-route-sweep.smoke.test.ts` fails, which fails the smoke job
and the CI gate. Release then fails at "Wait for CI", so no release has shipped
since a020be8. Open PRs inherit the failure. `main` has no up-to-date-branch
requirement, so two individually green PRs combined into a red main.

### Design
Map the three routes in the audit action map (decision: audit, not exempt —
they carry credential config, like the audited `agent.token.*` and
`agent.chat-credential.*` entries). New `admin/src/audit-actions-credential-routes.ts`
exporting `AUDIT_ACTIONS_CREDENTIAL_ROUTES`, spread into `AUDIT_ACTIONS`.
- `POST /agents/:id/credential-routes` → `agent.credential-route.create`
- `PATCH /agents/:id/credential-routes/:routeId` → `agent.credential-route.update`
- `DELETE /agents/:id/credential-routes/:routeId` → `agent.credential-route.delete`
`targetType: "credential-route"`, `agentParam: "id"`, `targetParam: "routeId"`
(update/delete). `describe` carries ids only (routeId); never a credential
source value, literal or upstream secret. The baseline is untouched: a new
route is mapped, never baselined.

### Tasks
| Task | Depends on | HITL |
|---|---|---|
| fix-agent-main-audit-route-sweep-1.1 | — | |

Safe to deploy standalone: yes (additive map entries).
Not carried: process change (require up-to-date branches / merge queue) is a
repo-settings decision left to the owner, not queued.

### Decision Log
- audit vs exempt: audit — credential config, matches sibling credential entries.
