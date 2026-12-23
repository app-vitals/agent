# Roadmap: config-ux

Session: `config-ux` · Home repo: `app-vitals/agent` · Also targets: `app-vitals/shipwright`
Status: Active. Update each phase row as it is planned and completed. This file is a roadmap, not a spec: it is never registered as a spec document. Each phase below becomes its own short spec (`PRODUCT-SPEC.md` for phase 1, then `SPEC-0002.md`, ...) cut from the phase brief right before that phase's plan-session, so each pass plans only one small slice.

## Goal
Make configuring agents and the account easier to understand, by reorganizing, renaming, relabeling and cross-linking what already exists. No new features. No new wizard (the existing agent provisioning flow for agent, Slack and GitHub stays as is).

## Decisions already made
- Three permission tiers. Agent members edit all settings of their agents. Account-level settings (images, registries, allowed services, GitHub Enterprise apps, templates, Slack config token, system crons, audit events) are edited only by account owners and platform admins, and agents may only use what the account approves. Platform admins see across accounts; owners see only their own account but configure it like an admin.
- Creating and deleting agents is owner/admin only (members can do neither). Owner creation is limited by the existing per-account agent quota.
- Audit events for owners is a view scoped to their account. GitHub Enterprise app setup is account-specific (already keyed by account in the data model).
- Hide platform-managed items users cannot change (default task-store, admin and chat credential routes, git/gh route groups; identity ids), keeping custom credential routes.
- Templates are the account-level defaults for new agents. Two layers: specialist defaults (code, read-only in the UI) and the account template (UI). A new agent is seeded with everything in the template; a later "Sync with template" never overwrites items changed away from it. Start simple; revisit the sync semantics after real use (templates are about to be tested). Name stays "Template".
- Connectors: MCP servers stay free-form; only Slack and GitHub get guided cards.

## How to run it
1. Pick the next phase whose dependencies are done (table below).
2. Cut a one-page spec for that phase from its brief (Problem, Scope, Out of scope, Acceptance, Blast radius).
3. `/shipwright:plan-session config-ux --repos app-vitals/shipwright` (same session every time; each pass plans only the unplanned spec).
4. Update the phase Status here with the plan PR link when queued; update again when its tasks are done.
Keep each pass to about 8 tasks.

Spec and task numbers are not phase numbers. The session numbers specs and task milestones in the order they are planned: phase 1 is spec 1 (tasks 1.x), phase 2 is spec 2 (2.x), an unplanned follow-up (agent services access) took spec 3 (3.x), phase 3 is spec 4 (4.x), phase 4 is spec 5 (5.x), phase 6 is spec 6 (6.x) with a no-spec follow-up at milestone 7, phase 7 is spec 7 (8.x) with a no-spec follow-up at milestone 9, phase 8 is spec 8 (10.x), and phase 5 (docs refresh) is spec 10 (15.x). Each phase row above names its spec. Before writing tasks, probe the task store for the chosen task-id prefix and verify no collision (ids omit the repo).

## Every phase must carry (checklist from the blast-radius scan)
- Agent-repo work lands first; shipwright tasks that consume it depend on it with a dependency edge (no pin/deploy-check tasks). Shipwright's `docs/platform/*` is a generated snapshot refreshed only by the platform bump PR and must not be edited by hand.
- Update tests that assert labels, sections or guards: agent `admin-ui-settings-layout.unit.test.ts`, `admin-ui-settings-layout.merge.unit.test.ts`, `admin-ui-pages.unit.test.ts`, `admin-ui-agent-sections.unit.test.ts`, `admin-ui-settings.smoke.test.ts`, `admin-extension.unit.test.ts`, `account-route-auth-sweep.smoke.test.ts`, `admin-ui-route-auth-sweep.smoke.test.ts`, e2e `settings-nav`, `agents-page`, `real/member-agents`, `real/owner-access`, `real/admin-access`, `real/agent-management`; shipwright `coding-settings-nav.unit.test.ts`, `composed-surface.fixtures.ts` and smoke, `admin-ui-system-crons.smoke.test.ts`, e2e `real/admin-access`, `real/member-access`, `agents-page`.
- Update docs that describe the affected pages: agent `docs/admin-service.md`, `admin-console-glossary.md`, `github-enterprise-apps.md`, `configuration-agent.md`, `self-serve.md`; shipwright `docs/agent-web-ui.md`, site `admin-console.mdx`, `admin-console-glossary.mdx`, and the reels (`settings-overview`, `agent-detail-overview`, `new-agent-overview`, `system-crons`, each with a generated twin). Reels are out of scope: the built reel and its narration audio can only be produced on the reference Mac with the sizzle plugin (see `site/reels/README.md`), so agents cannot rebuild them; agent docs ride with each phase.
- Preserve old URLs and POST redirects when a tab or page is renamed (`AGENT_POST_SECTIONS` redirects back to the owning tab).

## Phases
| # | Scope | Repos | Depends on | Status |
|---|---|---|---|---|
| 1 | Permission helpers; agent members edit all their agent's settings; image id editable by members and owners | agent, shipwright | none | Done (spec 1) |
| 2 | Owner CRUD of registries, images, allowed services and GitHub Enterprise apps; owner read of audit events; "+ New agent" for owners below their agent limit | agent, shipwright | 1 | Done (spec 2) |
| 3 | Settings sidebar regroup; hide platform-managed items | agent, shipwright | 2 | Done (spec 4) |
| 4 | Agent tab regroup and rename; New Agent form uses same groups | agent, shipwright | 3 | Done (spec 5) |
| 5 | Docs and reels refresh for phases 2-4 | agent, shipwright | 4 | Planned (spec 10, tasks config-ux-15.x; docs only, reels left for a human since they can only be built on the reference Mac) |
| 6 | Template page layout, two-layer display, one source vocabulary, Sync UI | agent, shipwright | 4 | Done (spec 6, plus a no-spec follow-up at milestone 7) |
| 7 | Template coverage A: policy, repos, image, services | agent | 6 | Done (spec 7, tasks config-ux-8.x, with a no-spec follow-up at milestone 9) |
| 8 | Template coverage B: allowlists, default members, MCP servers, credential routes | agent | 7 | Planned (spec 8, tasks config-ux-10.x) |
| 9 | Overview summary, cross-link buttons, inline helper text | agent, shipwright | 4, 6 | Not planned |
| 10 | Settings search (optional; decide after 9) | agent | 3, 4 | Not planned |

## Phase briefs

### Phase 1: permission helpers and agent-member editing (agent only)
Problem: authorization is ad hoc `isAdmin` checks. Agent members get a stripped-down page (`stripManagementControls`) and `canManage` defaults to admin.
Scope: add `canConfigureAccount` (owner of the selected account or platform admin) and `canConfigureAgent` (agent member, or `canConfigureAccount` for the agent's account, or platform admin) in one module; route `assertCanManageAgent` (`admin-ui.ts:2113`), `resolveViewerRole`/`scopeCanManageAgent` (`caller-scope.ts`), the `canManage` default (`admin-ui-pages.ts:2273`) and the API field guards (`agents-api.ts` ~2753-3041, 3394-3496) through them. Agent members become `canManage` for their agents (Members, Slack, GitHub, tokens, MCP card, repo removal). `imageId` becomes editable by admins, owners and members, still limited to the agent's account images. Delete and create stay owner/admin; `githubUsername`, `specialty`, `selfHosted`, `accountId` and `podServiceAccountName` stay platform-admin-only.
Out of scope: owner access to account-level pages (phase 2); nav changes.
Decided: members get owner parity plus `imageId`; every other platform-admin-only field stays platform-admin-only.
Blast radius: `admin-ui.ts` (132 `isAdmin` hits, ~43 `assertCanManageAgent` call sites), `admin-ui-pages.ts`, `agents-api.ts` (23), `api-auth.ts` (12), `caller-scope.ts`, `admin-ui-mcp-servers.ts`; shipwright keeps a copy of `assertCanManageAgent` in `admin-ui-coding.ts:516` (migrate in phase 2). Tests: pages unit, member/owner/admin real e2e, auth-sweep smoke.

### Phase 2: account-level settings for owners (agent + shipwright)
Scope (owners get full create/read/update/delete on registries, images, allowed services and GitHub Enterprise apps, and read-only access to audit events scoped to their account): replace `requireAdmin` with `canConfigureAccount` on registries, images, allowed services (`admin-ui-images.ts`, `account-images-api.ts`, `account-allowed-services-api.ts`, `admin-ui-allowed-services.ts`), GitHub Enterprise (`admin-ui-github-enterprise.ts`, `github-enterprise-api.ts`), and audit events (forced account filter for owners); nav flags `adminOnly` to `ownerOnly` for those items. Show "+ New agent" to owners relying on the existing quota check (`checkAccountQuota`, platform admins bypass). The Services card's "Add to allowlist" becomes "ask an owner or admin" when the viewer is only an agent member. (The Agent image card and `imageId` editing land in phase 1.) Shipwright: replace its local `assertCanManageAgent` copy and owner-scope the coding data views (`admin-ui-coding.ts`, `view-scope.ts`, `session-scope.ts`) as needed.
Out of scope: sidebar regrouping; hiding platform rows.
Blast radius: `requireAdmin` clusters (images 10, GHE api 9, account-images-api 7, GHE ui 5, accounts 4, allowed-services api 3, audit 2); tests for those pages; e2e `real/owner-access`, `real/admin-access`, `real/member-access*`.

### Phase 3: settings sidebar regroup and hide platform-managed items
Scope: sections become Personal / Account (owners and admins, scoped to the selected account) / Platform (admin-only, cross-account only); rename "Account"/"Accounts" so they differ ("Account" and "All accounts"); move Templates, GitHub Enterprise, Slack config token, System crons, Registries, Images, Allowed services, Audit events under Account. Hide platform-generated credential routes (task-store, admin, chat, api/git/gh groups) from the Credential routes card, keep custom routes with an explanatory empty state; collapse or hide identity id rows on "Owner & identities".
Blast radius: `admin-ui-settings-layout.ts`, `admin-extension.ts` nav contribution contract (`SettingsNavContribution` section/label), shipwright `coding-settings-nav.ts` (System crons currently under Platform), `admin-ui-settings-layout.unit.test.ts` (~83 lines), `e2e/settings-nav.e2e.ts` (~39), shipwright `composed-surface` fixtures, `admin-access`/`member-access` e2e label lists.

### Phase 4: agent tabs and New Agent form
Scope: rename and regroup the five agent tabs (General, Automation, Configuration, Access, Extensions) into Overview, Automation, Environment & Repos (env vars, credentials incl. credential routes, services, repos, image), Integrations (Slack, GitHub, MCP servers, plugins, marketplaces, tools), Access & Identity (members, allowlists, owner and identities, tokens), Policy (agent policy, phase methodology). Overview shows specialty and runtime (today only on the create form). Split the New Agent form (`renderNewLocalAgentPage`) into grouped sections with the same names and order; reuse existing fields and flow. Keep old tab URLs working (redirect). Extension cards (shipwright: GitHub Installations, Phase Methodology, Agent image, Cron help) must declare their new section.
Blast radius: `AGENT_SECTIONS`/`AGENT_POST_SECTIONS`, `admin-ui-pages.ts` section bodies, extension card placement in `admin-extension.ts` and `coding-admin-extension.ts`; tests `admin-ui-pages.unit.test.ts` (~20), `admin-ui-agent-sections.unit.test.ts`, `admin-local-agent.smoke.test.ts` (~32), `admin-ui.smoke.test.ts`, `agents-page.e2e.ts`, `real/*`.

### Phase 5: docs and reels refresh (docs only; reels skipped)
Planned as spec 10 (tasks config-ux-15.x) for the docs pages only. Reels are skipped: the built reels and their narration audio can only be produced on the reference Mac with the sizzle plugin and its recorded system voice (`site/reels/README.md`), which agents do not have, and CI does not compare reel sources to built output. Agent docs are updated inside each phase's own tasks; the four affected reel sources (settings-overview, agent-detail-overview, new-agent-overview, system-crons) and their built output are left for a human to refresh when wanted.

### Phase 6: template page layout, two layers, vocabulary, Sync UI
Scope: lay the template page out with the same sections as the agent tabs; show specialist defaults as read-only "Built-in" rows above editable account items with an Override action; one source vocabulary on every agent row (Built-in, Template, Custom) replacing the mixed Built-in/Custom and template/custom badges; replace the four template-card buttons (Detach, Reattach, Reset all, Apply template settings) with "Sync with template" (preview: added, updated, removed, left alone because customized) and a destructive "Reset to template". Engine behavior unchanged (automatic fan-out stays); decide after testing whether template edits keep propagating automatically.
Blast radius: `admin-ui-templates.ts`, `admin-ui-templates-pages.ts`, `agent-template-reconcile.ts` (read only, plus a dry-run preview), drift view `admin-ui.ts:2125-2150`; tests `admin-ui-templates*.test.ts`, `admin-ui-agent-template.smoke.test.ts`; shipwright badges on system crons and phase methodology.

### Phase 7: template coverage A (policy, repos, image, services)
Scope: extend `setting` template items to typed values (booleans and integers) and add the policy fields (`autoPostReviews`, `allowSelfReview`, `cleanupMergedWorktrees`, `minConfidence`, `maxFindings`, `cleanupAfterDays`, `reviewRetentionDays`), `repos`, `imageId` (approved images only), `services`. Seed at creation; include in Sync preview.
Design risk to resolve at plan time: "sync without overwriting changes" needs a per-field source marker for scalar agent fields (agent value vs template value), likely an additive migration; today `setting` items apply once at creation only.
Blast radius: `agent-template-items.ts` (`TEMPLATE_SETTING_KEYS`, boolean-only payload), `agent-template-merge.ts`, `agent-template-reconcile.ts`, `template-seed.ts`, template editor and API, Prisma schema and a migration; ~14 template test files.

### Phase 8: template coverage B (allowlists, default members, MCP servers, credential routes)
Scope: template-able `reviewAuthorAllowlist`, `patchAuthorAllowlist`, default members, MCP servers, custom credential routes. MCP servers and credential routes can hold secrets: reuse the existing encryption path; never echo values; security review before merge. Not template-able by nature: Slack ids and tokens, GitHub username and installations, task store tokens, identity ids.

### Phase 9: Overview summary, cross-links, inline help, collapsible template sections
Scope: one "configured settings" card at the top of Overview built from data already computed (template state, repos, GitHub apps and installations, Slack, missing env vars, crons, plugins, MCP servers needing authorization), each linking to the tab that fixes it; cross-link buttons for settings that live elsewhere (Slack card to the account Slack config token, env vars to template env vars, GitHub card to GitHub Enterprise, Services to Allowed services); promote key help-catalogue text from tooltips to a sentence under the control (Agent Policy, Services, allowlists, Restrict Slack).
Added (Dan, 2026-12-18): make the template page sections collapsible, default collapsed. Each section header (`<details>`/`<summary>`, no JavaScript) shows a one-line summary of what is inside (for example "Environment & repos: 4 env vars, 2 repos, image set, services set"), so the collapsed page doubles as an overview of the template. A section opens when the page is reached with its anchor, after a save in one of its cards, or when it has an error; an Expand all / Collapse all control; the account and agent-type picker stays visible; each card keeps its own Save. Plan it after phase 8's template page tasks (config-ux-10.4 and 10.6) so the edits do not collide. Considered and rejected: tabs mirroring the agent tabs (two levels of navigation inside Settings, everything behind clicks).

### Phase 10: settings search (optional)
Sidebar search box that filters pages and shows matching sections in place. Defer until phases 3-4 settle; navigation fixes may remove the need.

## Parking lot (not in scope; features, not reorganization)
Topology view of an agent; template picker for environments and crons; single catalog for plugins, MCP and tools with Active/Not active grouping; per-agent model setting in the UI; own-machine compute; usage and limits page; inbound channel page; connector catalog.

## Open questions (resolve before the named phase)
- Phase 6: should template edits keep propagating automatically, or only on "Sync"?
- Phase 7: per-field source marker design for sync without overwrite.
