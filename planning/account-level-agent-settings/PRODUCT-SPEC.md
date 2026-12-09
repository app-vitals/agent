<!-- shipwright: session=account-level-agent-settings repos=app-vitals/agent,app-vitals/shipwright spec=0001 -->
# Account-Level Phase Methodology (Reviewer) Templates — Product Specification

**Date**: 2026-12-09
**Session**: account-level-agent-settings
**Repos**: app-vitals/agent, app-vitals/shipwright
**Status**: Draft

## Overview

Account templates already give every agent in an account a default set of plugins and marketplaces. This adds the missing third setting, the per-phase subagent override (phase methodology, for example the `review` reviewer list), as a new template item kind, so an operator can set it once for an account instead of editing each agent. Per-agent overrides keep working and win over the template.

## Problem Statement

An operator who wants every agent in an account to use a second reviewer (for example `base:code-reviewer,extra:deploy-reviewer@opus`) must edit the review setting on each agent in the admin console. Plugins and marketplaces can already be set once per account through Settings > Templates, but phase methodology is not a template item kind (the template kinds are `env`, `tool`, `plugin`, `cron`, `marketplace`, `setting`), so it cannot. Each new agent also starts without it.

## Users & Context

- **Operators ** configure accounts in the admin console (Settings > Templates) and want one change to cover all agents in an account.
- **Agents** receive the effective value through `GET /agents/:id/config` (`phaseMethodology`), polled by the runtime every 60 seconds.

---

## Features

### Feature 1: `phaseMethodology` template item kind and reconcile (app-vitals/agent)

**Priority**: High
**Description**: A new template item kind `phaseMethodology` (key = phase name, payload `{ subagentType: string }`) that the template reconcile applies to each attached agent as template-sourced rows, with the same rules already used for marketplaces.

**User Stories**:
- As an operator, I want to put a review setting on an account template so that every attached agent gets it.
- As an operator, I want an agent's own value to win so that I can still tune one agent.

**Requirements**:
- `AGENT_TEMPLATE_ITEM_KINDS` gains `phaseMethodology`. The key must be one of the six phases (`prd`, `plan-session`, `review`, `patch`, `deploy`, `dev-task`) and the payload value is validated with the same rules as `PUT /agents/:id/phase-methodology` (including the comma-separated list and `@model` suffix form). An unknown phase or an invalid value is a 422 on `PUT /templates` and on the Settings > Templates page.
- The reconcile (boot, template-write fan-out, `POST /agents/:id/template/reconcile`, reset) applies the kind through a new write capability on the `AgentPhaseMethodologyServiceLike` extension port, in the same layer-merge order and with the same rules as marketplaces: a missing phase row is created with `rowSource = template`; a `template` row with a different value is updated in place; an enabled `custom` row with the same value is adopted; a `custom` row with a different value is left alone and reported as a conflict; a `template` row no layer defines any more is deleted; `custom` rows are never deleted; a tombstoned row is neither re-added nor re-enabled.
- Reset-to-template for the kind drops the agent's custom rows and tombstones for template-defined phases and re-creates them from the template. Detached agents and unknown specialties are untouched.
- The reconcile result gains an optional `counts.phaseMethodology` (`created`, `updated`, `adopted`, `deleted`).
- The port's new methods are optional and additive: with no extension supplying them, the kind is accepted in templates but applying it is a no-op that is reported, and nothing else changes.
- The Helm `admin.templateSeed` is unchanged (it keeps accepting only `marketplaces` and `plugins`).
- Settings > Templates gets a form for the kind (phase select plus reviewer-list text field, same labels as the agent page). Agent-page rows show a `template` or `custom` badge, as plugins and marketplaces do.
- The docs (`docs/` agent-ops and agent API pages) describe the new kind.

**Acceptance Criteria**:
- [ ] `PUT /templates` accepts a `phaseMethodology` item for each of the six phases and returns 422 for an unknown phase or an invalid value, with the same messages as the per-agent route.
- [ ] An integration test shows a reconcile creates, updates in place, adopts, reports a conflict for, and deletes `phaseMethodology` rows following the marketplace rules, never touches `custom` rows or detached agents, and is idempotent (a second reconcile writes nothing).
- [ ] An integration test shows reset-to-template restores the template value and drops custom rows and tombstones for template-defined phases.
- [ ] A unit test shows the kind is rejected when absent from an older extension (no-op plus reported), not a crash.
- [ ] The template editor smoke test covers adding, editing and removing a `phaseMethodology` item, and the agent-page smoke test covers the `template` and `custom` badges.
- [ ] The Helm seed unit tests still reject a `phaseMethodology` key.

**Technical Considerations**: Mirrors `reconcileMarketplaces` in `admin/src/agent-template-reconcile.ts` (transaction, conflict reporting, `counts`), the kind list and payload checks in `admin/src/agent-template-items.ts` and `admin/src/agent-templates.ts`, and the editor cases in `admin/src/admin-ui-templates.ts`. Today `AgentPhaseMethodologyServiceLike` only has `list(agentId)`; the reconcile needs a write path, exposed as optional methods so existing extensions keep compiling. The agent-page badge for methodology rows is rendered by the Shipwright coding extension (Feature 2), so Feature 1's UI part is the template editor only.

**Source Map**:
- `app-vitals/agent`: `admin/src/agent-template-items.ts` — add the kind and key/payload validation
- `app-vitals/agent`: `admin/src/agent-templates.ts` — payload schema and per-kind checks
- `app-vitals/agent`: `admin/src/agent-templates-api.ts` — 422 messages and OpenAPI description
- `app-vitals/agent`: `admin/src/agent-template-reconcile.ts` — new `reconcilePhaseMethodology`, `counts`, reset
- `app-vitals/agent`: `admin/src/api.ts` — extend `AgentPhaseMethodologyServiceLike` with optional write methods
- `app-vitals/agent`: `admin/src/admin-extension.ts` — pass the port through
- `app-vitals/agent`: `admin/src/admin-ui-templates.ts`, `admin/src/admin-ui-templates-pages.ts` — editor form
- `app-vitals/agent`: `docs/` agent-ops and API pages — document the kind

**Testing Strategy**: Layer: integration for the reconcile and API (real database, extension port supplied as a test double); unit for validation and seed rejection; smoke for the editor pages.

---

### Feature 2: Template-sourced phase methodology rows (app-vitals/shipwright)

**Priority**: High
**Description**: Shipwright's coding extension implements the new port methods so template-sourced phase methodology rows are stored, reach `GET /agents/:id/config` as `phaseMethodology`, and show badges on the agent page.

**User Stories**:
- As an operator, I want to see on the agent page whether a reviewer value came from the template or was set by hand.
- As an agent, I want the template value in my config bundle within one sync tick.

**Requirements**:
- `AgentPhaseMethodology` gains `rowSource` (`template` | `custom`, default `custom`) and `enabled` (default true; false is a tombstone), with a migration. Existing rows become `custom`, so nothing changes for existing agents.
- The service implements the new port methods: create-from-template, update-in-place, adopt, delete-template-row, tombstone and reset, with the same semantics as `AgentMarketplaceService`. `PUT /agents/:id/phase-methodology` stamps `custom`/enabled, and `DELETE` on a `template` row tombstones it while `DELETE` on a `custom` row removes it, as for marketplaces.
- `GET /agents/:id/config`'s `phaseMethodology` map carries only enabled rows (a tombstoned phase resolves to the default), and `GET /agents/:id/phase-methodology` lists `rowSource` and `enabled`.
- The agent page's methodology card shows `template` and `custom` badges and a disabled state for tombstones.
- Docs describe the columns, the badge and the delete-tombstones rule.
- Ordering: the agent change ships first and is backward compatible; this change then adopts the new agent package version.

**Acceptance Criteria**:
- [ ] A migration adds `rowSource` and `enabled` and a test shows existing rows read back as `custom`, enabled.
- [ ] An integration test shows a template reconcile through the real service creates a `template` row that appears in `GET /agents/:id/config` `phaseMethodology`, and that a tombstoned row is absent from it.
- [ ] An integration test shows `PUT` over a `template` row makes it `custom`, and `DELETE` of a `template` row tombstones it while `DELETE` of a `custom` row deletes it.
- [ ] A test asserts `GET /agents/:id/config` for an agent with a template review row of `base:code-reviewer,extra:deploy-reviewer@opus` returns that exact string.
- [ ] The agent-page card smoke test shows the `template`, `custom` and disabled states.
- [ ] A test shows an agent's own `custom` review row wins over a differing template value after a reconcile.

**Technical Considerations**: Mirrors `AgentMarketplaceService` (`addFromTemplate`, `upsert`, `remove`) and the marketplace card. The model, service and routes are in `admin/src/coding/` (`agent-phase-methodology.ts`, `agents-api-coding.ts`, `admin-ui-agent-cards.ts`), the Prisma model in the Shipwright admin schema. The runtime's resolution of `phaseMethodology` (`review.md`) is unchanged, because it already reads the map from `GET /agents/:id/config`. Open dependency for scheduling: this feature consumes the agent package release that carries Feature 1's port change.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/agent-phase-methodology.ts` — service write methods
- `app-vitals/shipwright`: `admin/src/coding/agents-api-coding.ts` — route semantics, list shape
- `app-vitals/shipwright`: `admin/src/coding/coding-admin-extension.ts` — supply the new port methods
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-agent-cards.ts` — badges
- `app-vitals/shipwright`: `admin/src/coding/openapi-schemas-coding.ts`, `admin/src/coding/openapi.coding.json` — list shape
- `app-vitals/shipwright`: `admin/prisma/schema.prisma` (or the coding Prisma schema) and a new migration
- `app-vitals/shipwright`: `docs/platform/agent.md`, `docs/platform/agent-ops.md`, `docs/platform/agent-api.md` — document

**Testing Strategy**: Layer: integration (real database, real service, real config route); smoke for the card; unit for none beyond validators reused.

---

## Technical Constraints

- Plugins and marketplaces keep their current template and per-agent behavior; no change to their code paths.
- The change in `app-vitals/agent` is additive and backward compatible: an extension that does not supply the new port methods keeps working.
- The runtime and `review.md` do not change.
- Template-sourced rows never overwrite or delete `custom` rows. A detached agent is never touched.
- No credentials or secrets are stored in the new kind.
- The agent repo is released before Shipwright adopts it.

## Scope

**In Scope**:
- New `phaseMethodology` template item kind, validation, reconcile, reset, `counts`, editor form and docs in the agent repo.
- `rowSource`/`enabled` columns, service methods, config output, agent-page badges and docs in Shipwright.
- All six phases.
- Applying the setting in a single account template (the layer-merge order across specialty and account is the existing one).

**Out of Scope**:
- Changing plugin or marketplace behavior.
- Helm `admin.templateSeed` support for the new kind.
- Deployment-wide (non-account) templates for this kind beyond what the existing template scoping already gives.
- A new "all agents in an account" setting outside templates.
- Enabling any specific extra reviewer.
- Changes to how the runtime resolves reviewers.

## Priorities & Sequence

Feature 1 first (app-vitals/agent), released as a package version. Feature 2 (app-vitals/shipwright) adopts it and depends on that release. The Shipwright migration and service work can be built in parallel with Feature 1 up to the point of consuming the new port types.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1: Template kind and reconcile | integration | Real database transaction and extension port double; the reconcile writes rows |
| 1: Validation and Helm seed rejection | unit | Pure validators, no I/O |
| 1: Template editor | smoke | Rendered admin pages, as the existing template pages |
| 2: Service, config route | integration | Real database, real service and route |
| 2: Agent-page badges | smoke | Rendered card |

## Resolved Decisions

- **Mechanism**: Copy template-sourced rows onto agents through the existing reconcile. — Rationale: matches plugins and marketplaces, shows a `template` badge, and gives tombstones and conflict reporting for free; live resolution would behave differently and need a separate inherited display.
- **Phases allowed**: all six phases. — Rationale: the row shape is identical, so restricting to `review` only adds a second change later.
- **Surfaces**: API, Settings > Templates editor and agent-page badges. — Rationale: the same three places plugins and marketplaces are managed.
- **Helm seed**: not extended. — Rationale: the seed writes only the deployment-wide template and would apply to every account; the reviewer choice is per account.
- **Precedence**: an agent's own `custom` row wins over a template value for that phase. — Rationale: one value per phase, same rule as marketplaces.
- **Home repo**: `app-vitals/agent`, with `app-vitals/shipwright` as a second target. — Rationale: the template code is in the agent repo; the methodology table and agent config route are in Shipwright.
- **Cross-repo contract**: optional, additive write methods on `AgentPhaseMethodologyServiceLike`. — Rationale: existing extensions keep compiling and the agent release can ship first.

## Success Criteria

An operator saves one account template with `review = base:code-reviewer,extra:deploy-reviewer@opus` and every attached, non-detached agent in that account returns that value from `GET /agents/:id/config` within one sync tick, verified by an automated integration test. An agent with its own review value keeps it. Removing the item from the template removes the template-sourced values and leaves custom ones. Plugins and marketplaces behave exactly as before, and the docs in both repos describe the new kind.
