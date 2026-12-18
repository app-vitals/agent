# Plan: credential-source-cleanup

Home repo: `app-vitals/agent`. Consumers (from the contract lookup): `app-vitals/shipwright`, `app-vitals/specialists`.

## Pass 1

### Goal
Credentials a route or integration needs should reach the runtime and broker without living in the user-editable agent env bundle. The bundle stays a fallback for operator vars. Retire the `agent-env:` credential source and move runtime-only secrets (Slack, voice, admin token) out of the bundle.

### Design
- **Credential routes card.** `admin/src/admin-ui-credential-routes.ts` is read-only today. Add an Add route form, edit and delete over the existing `/agents/{id}/credential-routes` API. Offer `literal` only: `credentialSource` is the bare string `literal` and the secret goes in `credentialValue` (write-only, encrypted, up to 8192 chars; omit on edit to keep it). `github-app` stays API-only (git/gh routes; the platform already generates them).
- **Platform source.** The three generated routes (task store, admin, chat) use `agent-env:` in `default-credential-routes.ts`; `runtime/credential-broker-routes.ts` derives the child-env `tokenVar` from it. Add a platform-managed source that carries the same token-var information so child-env blanking does not depend on an operator-visible source kind.
- **Known gap.** A custom `agent-env:KEY` route is not hidden from the `claude -p` child: `applyBrokerRouting` (lib/child-env.ts) blanks a token only when the upstream equals one of three platform URL vars. `literal` never enters the bundle.
- **Release shape.** Release N: new source, form, deprecation notice, migration script (with rollback). Operators run the script, verify, and move to N+1, which removes `agent-env:`. Docs for customers are written separately by the owner.
- **Migration script.** Copies each stored `agent-env:KEY` route value into an encrypted literal without rotation. Dry run by default; verifies each route resolves; clearing the env var is a separate flag. Rollback switches the route back to `agent-env:KEY` and re-sets the env var from the stored literal, so it works after clearing.
- **Runtime-only secrets.** Slack bot/app tokens (written by `slack-provisioning-service.ts`, read by `runtime/config.ts`, `slack-startup.ts`, `boot.ts`), voice keys (`runtime/voice.ts`) and the task-store admin token move to a runtime-key-only record fetched like MCP `resolved`. The runtime prefers the record and falls back to the bundle until migrated. Each has a migration script with rollback.
- **Denylist.** `buildChildEnv` stays a denylist fallback; it shrinks to leftovers and legacy names after milestone 3.

### Breaking Change Safety
- Removing `agent-env:` (2.1) changes `credentialSource` in `admin/openapi.platform.json` and the exported surface: breaking. Order is add (1.x) → migrate (1.4, 1.5 HITL) → remove (2.1), with paired consumer tasks 2.2 and 2.3 on `@released`.
- Dropping the bundle fallback (3.5) follows the same shape (3.1–3.3 add, 3.4 migrate, 3.5 remove). Consumer pairing for 3.5 is left to the breaking-change gate at PR time (see Decision Log).

### Tasks
| Task | Title | Deps | HITL |
|---|---|---|---|
| 1.1 | platform-managed source for generated routes | — | |
| 1.2 | Add route form + edit/delete (literal only) | — | |
| 1.3 | deprecate `agent-env:` | 1.1 | |
| 1.4 | migration script with rollback | 1.1 | |
| 1.5 | run script on our cluster, verify, clear env | 1.3, 1.4 | ⚠ HITL |
| 2.1 | remove `agent-env:` | 1.5 | |
| 2.2 | shipwright consumer bump | 2.1@released | |
| 2.3 | specialists consumer bump | 2.1@released | |
| 3.1 | Slack tokens to runtime-only record + script | — | |
| 3.2 | voice keys, same shape | 3.1 | |
| 3.3 | task-store admin token, same shape | 3.1 | |
| 3.4 | run 3.1–3.3 scripts on cluster, verify, clear | 3.1, 3.2, 3.3 | ⚠ HITL |
| 3.5 | drop bundle fallback, trim lists | 3.4 | |

Milestones 1 and 3 are independent; only 2.1 waits on the human step 1.5.

### Decision Log
- Form sources: defaulted to `literal` only; `github-app` has no custom use case today.
- No customer migration guide task: the owner writes it separately.
- HITL tasks contain only the manual cluster work; dependent tasks proceed when marked done.
- 3.2/3.3 depend on 3.1 only to reuse its record and resolve pattern.
- Consumer pairing: only 2.1 is paired (OpenAPI break). 3.5 is left to the breaking-change gate; pairing it now would put two same-branch consumer tasks (`chore/platform-release`) in one bundle, one of them held behind a HITL step.
- The `@released` edge is valid: tasks in `app-vitals/agent` have non-null `releasedAt`.

## Pass 2 — 2026-12-16 — no new spec (follow-up found during pass 1 execution)

### Goal
Agents running `dev-task` could not read this plan: task `source` points at `planning/{session}/PLAN.md`, which exists only on the unmerged `docs/plan-{session}` branch. One run (task 1.1) improvised `GET /documents/{planDocumentId}`, which the task-store credential policy rejects (only `GET /documents` and `PATCH /documents/*` are allowed), and blocked. Another run (3.1) found the file only because the planning worktree was on the same machine.

### Design
- `dev-task` (`plugins/shipwright/commands/dev-task.md`, with its references) never says how to load the plan a task's `source` names. Add an explicit step: read `source` from the worktree; if absent, read it from `origin/docs/plan-{session}` of the session's **home repo** (`GET /sessions/{session}` gives `homeRepo`), using `git fetch` then `git show origin/docs/plan-{session}:{source}`. This also covers cross-repo tasks, whose own repo has no docs branch.
- The agent must never fetch the plan through `/documents/{id}`. The route policy is unchanged.
- If the file is on neither `main` nor the docs branch, block the task with a clear reason instead of improvising.
- `dev-task.content.test.ts` asserts on this text; update it with the change.

### Breaking Change Safety
Additive instruction text. Safe to deploy standalone: yes.

### Tasks
| Task | Title | Deps | HITL |
|---|---|---|---|
| 4.1 | read the plan from the docs branch when `source` is not on main | — | |

### Decision Log
- Plan access: defaulted to the docs-branch fallback over a policy change or gating tasks on the docs PR merge (owner's choice, option 1).
- The single task lives in `app-vitals/shipwright`, the plugin's repo; the session already lists it as a target repo.

## Pass 3 — 2026-12-18 — no new spec (migration flow clarification)

### Goal
Correct the migration flow. Customers upgrade to the release with the migration script (`agent-env:` still supported), run the script (copy to literal or record, switch, verify; env values stay), then upgrade to the release where `agent-env:` and the bundle fallback are gone. Leftover env values are cleaned up only after that. This supersedes the "clear" wording in tasks 1.5 and 3.4 above (Pass 1 text is left as written).

### Design
- 1.5 and 3.4 end at "copied, switched, verified"; env vars and bundle copies stay in place. Both scripts keep their separate clear flag, which is the post-upgrade cleanup.
- One new human task, 5.1, clears the leftovers on our own cluster after both removal releases: the migrated route env vars and the Slack, voice and admin-token bundle copies.

### Breaking Change Safety
No code change. Safe to deploy standalone: yes.

### Tasks
| Task | Title | Deps | HITL |
|---|---|---|---|
| 5.1 | clear leftover env values on our cluster | 2.1@released, 3.5@released | ⚠ HITL |

### Decision Log
- A single clearing task covers both milestones (owner's choice) instead of one per milestone.
- 1.5 and 3.4 were still pending when edited; their descriptions and acceptance criteria were updated in place.

## Pass 4 — 2026-12-18 — no new spec (gaps found after 1.1 shipped)

### Goal
Two gaps surfaced once `platform:NAME` shipped (1.1). (1) The generated-route templates in `admin/src/default-credential-routes.ts` still emit `agent-env:KEY`, kept on purpose until every runtime understands `platform:NAME` (a runtime built before that support drops a route with that source and leaves the real token in the child env). Removing `agent-env:` (2.1) before switching them would break every agent's task-store, admin and chat routes. (2) New agents still get the tools token (`admin/src/agent-tools-token.ts`) and, after the 3.x work, would still be provisioned values into the env bundle.

### Design
- `platform:NAME` has no value: it names a credential the platform already holds and rotates (tools token, pod-supplied task-store and chat tokens). It appears only on generated routes; operators cannot enter it. Literals are for operator-entered custom routes, with manual rotation by editing the route.
- 6.1 switches the templates to `platform:NAME`. It waits on the release that carries 1.1. Lagging runtime images (shipwright and specialists) are the rolling-deploy hazard the template comment names; the owner decides when to release it.
- 6.2 stops provisioning the tools token, voice keys and admin token into the bundle for new agents, using the runtime-only record from 3.1 where one applies, so a new agent starts with nothing of these in its bundle.
- 2.1 now depends on 6.1 and 6.2 so removal cannot ship first.

### Breaking Change Safety
6.1 is additive on the wire but changes what generated routes emit; it must not release before runtimes understand `platform:NAME`. 6.2 changes provisioning only for new agents. Safe to deploy standalone: 6.1 no (gated on 1.1 released), 6.2 yes.

### Tasks
| Task | Title | Deps | HITL |
|---|---|---|---|
| 6.1 | switch generated-route templates to `platform:NAME` | 1.1@released | |
| 6.2 | new agents get no tools token, voice or admin-token values in the bundle | 3.2, 3.3 | |
| 2.1 | (amended) now also depends on 6.1, 6.2 | 1.5, 6.1, 6.2 | |

### Decision Log
- `platform:NAME` kept for the three generated routes (owner's choice) over literals everywhere: those tokens are minted and rotated by the platform.
- 2.1 depends on both 6.1 and 6.2 (owner's call).
- No pre-release check of runtime image versions is encoded in a task; the dependency edge is the gate.

## Pass 5 — 2026-12-18 — no new spec (a script that calls Slack through the broker)

### Goal
An agent uses the Slack bot token through a custom broker route (a script, not the Slack MCP). That route resolves its credential from the env bundle via `agent-env:SLACK_BOT_TOKEN`. Once the token lives in the runtime-only record (3.1) and the bundle fallback (3.5) and `agent-env:` (2.1) are removed, the route would stop resolving. Copying the value into a literal would go stale at the next Slack reinstall, because OAuth updates the record, not the literal.

### Design
- Let a custom route name a platform-held runtime credential as its source, from a fixed allowlist of names (a subset of `RUNTIME_CREDENTIAL_NAMES` in `admin/src/agent-runtime-credentials.ts`). The broker resolves the value from the runtime-only record (record first, bundle fallback until 3.5), so it follows reinstalls and rotation with no copy. Operators choose a name from the allowlist; they never enter free text for this source.
- Allowlist proposal: `SLACK_BOT_TOKEN`, `GROQ_API_KEY`, `ELEVENLABS_API_KEY` (API-style credentials a script might call). Not `SLACK_APP_TOKEN` (socket-mode, runtime only) and not the task-store admin token (privileged, never model-usable).
- Use a source prefix distinct from the generated routes' `platform:<route>` (`lib/credential-source.ts` keys those by route name), for example `runtime:SLACK_BOT_TOKEN`; the implementer picks the final spelling consistent with that file.
- Extend the 1.4 migration script so an `agent-env:KEY` route whose KEY is on the allowlist converts to this source instead of a literal.
- The route's method/path policy still applies; recommend a tight allowlist (for example only `chat.postMessage`). Unlike the Slack MCP, a broker route has no channel allow/deny lists or rate limit.

### Breaking Change Safety
Additive: a new source value on custom routes (OpenAPI enum/description changes additively). Must ship before 3.5 and 2.1 so the route keeps resolving. Safe to deploy standalone: yes.

### Tasks
| Task | Title | Deps | HITL |
|---|---|---|---|
| 7.1 | custom routes can name a platform-held runtime credential | 3.1 | |
| 3.5 | (amended) also depends on 7.1 | 3.4, 7.1 | |
| 2.1 | (amended) also depends on 7.1 | 1.5, 6.1, 6.2, 7.1 | |

### Decision Log
- Option chosen by the owner: reference the platform-held credential (known fixed set of names) over a literal copy or moving the script to the MCP.
- Allowlist kept minimal; widening it later is additive.

## Pass 6 — 2026-12-18 — no new spec (source naming for 7.1)

Amends Pass 5. Operators see one prefix, `platform:`, for every credential the platform holds and no value is entered. Names are kebab-case and live in the same table as the generated routes (`PLATFORM_CREDENTIAL_SOURCES` in `lib/credential-source.ts`, name to token var): `platform:task-store`, `platform:admin`, `platform:chat` for generated routes, and `platform:slack-bot`, `platform:groq`, `platform:elevenlabs` for custom routes. The validator enforces who may use which: generated routes use the first three; custom routes may use only the allowlisted runtime credentials. `SLACK_APP_TOKEN` and the task-store admin token get no name, so they cannot be referenced. This replaces the distinct `runtime:` prefix and uppercase env names suggested in Pass 5. No task is added; 7.1's text is updated to match.

### Decision Log
- One `platform:` prefix with kebab-case names (owner's choice) over `runtime:` with env names: consistent with the generated routes and decoupled from env var naming.

## Pass 7 — 2026-12-18 — no new spec (lifecycle of the migration scripts)

### Goal
The one-shot migration scripts (`migrate-credential-route-sources.ts`, `migrate-slack-runtime-credentials.ts`, `migrate-voice-runtime-credentials.ts`, `migrate-task-store-admin-token-credential.ts`, in `admin/src`) must outlive `2.1` and `3.5`: the final cleanup (5.1) clears leftovers across all agents with each script's clear flag, so they have to exist in the release it runs against. Customers on an already-deployed release keep their copy regardless of `main`.

### Design
- 2.1 and 3.5 each gain an acceptance criterion: the scripts' clear mode keeps working once `agent-env:` and the bundle fallback are gone, with a test. They do not delete the scripts.
- 8.1 deletes the scripts, their tests and any references after 5.1 is done.

### Breaking Change Safety
8.1 removes admin-side source files that may be part of the exported surface; the breaking-change gate classifies it at PR time. Safe to deploy standalone: yes once 5.1 is done.

### Tasks
| Task | Title | Deps | HITL |
|---|---|---|---|
| 8.1 | remove the one-shot migration scripts and their tests | 5.1 | |

### Decision Log
- 8.1 is a normal task (owner's choice), not a held one: customers keep the scripts in the releases they already have.
- Clearing stays scripted across all agents; the console editor is not used for it.

## Pass 8 — 2026-12-18 — no new spec (the tools token leaves the bundle)

Amends Pass 4 (task 6.2) and the verification and cleanup tasks 3.4, 3.5 and 5.1. Finding: `platform:admin` names `SHIPWRIGHT_AGENT_TOOLS_API_KEY` as the env var holding its token (`lib/credential-source.ts`), admin mints it into the env bundle (`admin/src/agent-tools-token.ts`) and the migration script never clears platform token vars. So the tools token cannot leave existing bundles until it has somewhere else to live. The target is the same as for the Slack tokens: the runtime-only record.

### Design
- 6.2 is one task: resolution (`platform:admin`, the broker and the child-env mapping read the record first, bundle as fallback), provisioning (admin mints and rotates into the record, so new agents never have it in the bundle), and a migration script that copies existing bundle values into the record without rotation (dry run, verify, clear flag, rollback), like 3.1 to 3.3.
- 3.4 (human) also runs the tools-token script and verifies admin calls; 3.5 also drops the tools-token bundle fallback; 5.1 clears the bundle copy with the script's clear flag. 3.4 and 3.5 gain a dependency on 6.2.

### Decision Log
- One task for 6.2 (owner's choice) over a split between the resolver change and the migration.
- The tools-token fallback removal and verification ride on the existing 3.4 and 3.5 steps instead of adding new tasks.

## Pass 9 — 2026-12-18 — no new spec (review fixes from the human-in-the-loop read)

Four gaps found when the plan was read end to end, fixed in place on pending tasks:
- 1.5 now depends on 7.1, so a stored `agent-env:SLACK_BOT_TOKEN` route converts to `platform:slack-bot` and not to a literal copy that goes stale at reinstall.
- The runtime-age check moves into 1.5's pre-flight: every runtime image in use and admin must include the releases carrying 1.1, 3.1-3.3 and 7.1 before any script runs. 6.1 and 6.2 depend on 1.5 so they cannot ship ahead of it. Only dependency edges gate this; no task encodes a pin or deploy step.
- 3.4's pre-flight now covers 6.2 as well as 3.1-3.3, and the 6.2 script is part of its run list, not a trailing line.
- 3.5's "clear mode keeps working" criterion and 8.1's deletion list include the 6.2 tools-token script (the five migration scripts in total).

### Decision Log
- Edits applied by the planner in place (owner's choice) to keep one editor and the plan in sync.
