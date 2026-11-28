# Plan: admin-agents-alpha-sort

Home repo: `app-vitals/agent`. Request: sort agents alphabetically on the admin Agents page (Shipwright admin consumes `@app-vitals/agent-admin`, so the change lands here and reaches Shipwright via the normal release/pin-bump chain). No product spec — verbal request.

## Pass 1 — 2026-11-28 — specs none (verbal description)

### Design
- **Business logic / APIs / DB:** none.
- **Views/UX:** `/admin/agents` (`renderAgentsPage`, `admin/src/admin-ui-pages.ts`) renders agents in the order `agentService.listAll()` / `listByIds()` return them (no `orderBy` anywhere on the path).
- **Chosen approach (Dan, option 2):** sort in `createAgentAccessChecks().resolveAccessibleAgents` (`admin/src/admin-ui.ts`) for both admin and non-admin paths, so every consumer (agents list, the list at `admin-ui.ts:4585`, and Shipwright's coding-extension agent switcher/queue views) is alphabetical.
- **Comparator:** case-insensitive `localeCompare` on `name`, `id` as stable tiebreak; copy the array (`[...agents].sort`) rather than mutating the service result.
- **Rejected:** sorting only in `renderAgentsPage` (narrower, but order would differ between views).
- **Tests:** unit test on `createAgentAccessChecks` with mixed-case, unsorted input via both `listAll` and `listByIds` fakes. Update any existing smoke test that asserts row order. No tests retired.

### Tasks
| Task | Title | Depends on | HITL |
|------|-------|-----------|------|
| admin-agents-alpha-sort-1.1 | feat: sort accessible agents alphabetically by name | — | |

### Dependency Map
```
[START]
  └─ admin-agents-alpha-sort-1.1: feat: sort accessible agents alphabetically by name (no deps)
```

### Breaking Change Safety
Safe to deploy standalone: yes. Ordering only; no renames, removals or constraints. Callers of `resolveAccessibleAgents` that assumed unspecified order are unaffected.

### Decision Log
- Sort location: Dan chose `resolveAccessibleAgents` over `renderAgentsPage` — one source of truth across views.
