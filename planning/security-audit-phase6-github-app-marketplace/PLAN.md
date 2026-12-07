# Plan: security-audit-phase6-github-app-marketplace

Phase 6 of an external security audit follow-up: GitHub App permissions and install scope, and marketplace pinning guidance. Home repo `app-vitals/agent` (admin service). No product spec; scope was agreed in conversation.

## Design

Approach: four small tasks in the admin service, one of them an operator action. Nothing changes the OpenAPI documents, the Prisma schema or `lib/admin-types.ts`, so no downstream pairing is needed.

**App workflow permission (1.1, 1.2).** The manifest used to create an agent's GitHub App always requested `workflows: write`, which lets an agent that can push edit `.github/workflows/**`: change CI, the required check, or any job that uses secrets. GitHub's REST API description allows only `write` for the `workflows` permission (there is no read level), so the safe default is to omit it; without it GitHub rejects a push that changes workflow files, even with `contents: write`. It becomes a template setting:
- The Phase 3 `setting` template kind holds agent fields applied at creation. The App permission is not an agent column, so it gets its own allowlist (`githubAppWorkflows`, boolean) and a separate resolver read when the manifest is built. The drift note and the Apply template settings flow never see it.
- Resolved from the agent's account template over the deployment template. A detached agent, an unknown specialty and any resolver failure use the default (omitted).
- The Templates page shows it under its own heading, "used when a GitHub App is created".
- Existing Apps keep the permission they have until an owner changes it in the App's settings on GitHub.
- Account and deployment templates can turn it on or off either way. Our own deployment turns it on in its deployment template through an operator task (1.2), so its coding agents keep today's behavior.

**Install form (2.1).** The org install form no longer pre-ticks repositories or falls back to All when the cache is empty: Selected is the default with nothing ticked and Install disabled until at least one repository is ticked; All stays an explicit choice. The backend already enforces 1 to the cap.

**Marketplace pinning (3.1).** Guidance where the operator decides: the `marketplace-ref` help tip and glossary recommend a tag or commit sha; adding a marketplace with an empty or default-branch ref saves it and shows a non-blocking warning; a docs paragraph is added. Nothing is enforced.

**DB**: none.

## Decision Log
- Default for a new App is no workflow permission, overridable per account or deployment through the template; "default read" is impossible because the permission has no read level.
- Detached agents ignore the template and get the default, consistent with creation-time settings.
- A separate allowlist and resolver keep the App permission out of the agent-column apply and drift flow.
- "Branch-like" means an empty ref or the usual default-branch names; no guessing at other names to avoid false alarms.
- Out of scope: org allow-list, scheduled sync, per-task token narrowing, chart changes.

## Tasks

| ID | Title | Depends on | Complexity | Model |
|----|-------|------------|-----------|-------|
| 1.1 | feat: add a template setting for the GitHub App workflow permission | | 4 | sonnet |
| 1.2 | chore: turn on workflow editing for GitHub Apps in our deployment's agent template (HITL) | 1.1@released | 1 | haiku |
| 2.1 | fix: default the org install form to selected repositories with none pre-ticked | | 2 | haiku |
| 3.1 | feat: recommend pinning a marketplace ref and warn when none is set | | 2 | haiku |

## Dependency Map

```
[START]
  ├─ 1.1 ── 1.2 (HITL, after 1.1 is released)
  ├─ 2.1
  └─ 3.1
```

## Breaking Change Safety

- 1.1 changes the default for Apps created after it deploys: they lack workflow-edit rights unless a template turns it on. Existing Apps are unaffected, and 1.2 restores the old behavior for our own deployment.
- 2.1 makes the install form stricter; the backend contract is unchanged.
- 3.1 adds an advisory warning only.
- Safe to deploy standalone: yes for every task; 1.2 waits for 1.1 to be released.
