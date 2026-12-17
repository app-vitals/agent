# Plan: security-followups-1

Pass 1 — 2026-12-15 — specs 1. Home repo `app-vitals/agent`; also `app-vitals/shipwright` and one deployment-config task.

## Approach
Tighten four controls without removing capability. Every change that could break a legitimate caller (console origin check, runtime-token allowlist) ships log-only first, then is enforced by a human-held task once the log is clean. The review-retention fix and the ops-scope changes are additive or narrowing with a named, verified consumer set.

## Investigation findings
- Retention: `REVIEW_FILE_RE` in `agent/src/coding/review-file-retention-sweep.ts` matches only `PR_REVIEW_{n}.md` and `pr_review_{n}.json`. The skill also writes `pr_{n}.diff`, `pr_{n}_files.txt`, `pr_{n}_claude_md.md` (`references/review/step7-dispatch.md`) and the reviewer/verifier JSON. `pr_post_{n}.json` is written to `/tmp` (`commands/review.md`), which is ephemeral, so it is excluded.
- Reconcile: `POST /agents/reconcile` is admin-only in its handler (`admin/src/agents-api.ts`). It is fleet-wide. The chart hook that used it was removed; the remaining caller is a release tool with a full-admin key.
- `platform.ops` was designed (cos-p10-ask-scopes) for a platform-operations agent: ask, repo scope fixes, cron enable/disable/schedule, chat tokens. Production holds no ops key today; service keys are all full-admin.
- `PATCH /agents/{id}` accepts `services` (compose YAML pinned to an allowlisted image) and `imageId`; ops callers can send both today.
- Runtime client calls found so far: config, crons list, crons/reconcile, template/reconcile, cron run POST/PATCH/GET, mcp-servers/resolved, credential-routes/resolved, repos POST/DELETE, `PATCH /agents/{id}`, chat-tokens/daily. Task 4.1 turns this into the authoritative table and drift test.
- The metrics dashboard has no cookie-authenticated unsafe routes (`metrics/src/api.ts`); the origin check covers the admin console only (about 64 unsafe routes in `admin-ui.ts`).

## Design
- **1:** replace the regex with one explicit anchored pattern capturing the PR number from every form the skill writes into `state/reviews/`; add a content test that reads `commands/review.md` and `references/review/*` and fails on an unmatched per-PR name under `state/reviews/`.
- **2:** one middleware mounted ahead of the console's unsafe routes; mode `off|log|enforce`, default `log`. Logs method, route, `Sec-Fetch-Site`, `Origin`, and which rule would refuse. Bearer requests and the OAuth callback are exempt.
- **3:** add `POST /agents/reconcile` to `PLATFORM_OPS_ROUTES` and widen the handler gate to `*` or ops; `platform.read` and agent tokens stay 403; audit records the real caller. Then (HITL) move the release tool, metrics and task-store keys off `*`.
- **4:** `RUNTIME_TOKEN_POLICY` beside `TOOLS_TOKEN_POLICY`, using the shared matcher; extensions declare runtime rules like they declare tools rules. Both enforcement points (DB-token path in `api-auth.ts`, extension guard) run it in `log` mode first. Drift test scans the runtime admin client for `/agents/` calls. Ops `PATCH /agents/{id}` refuses `services` and `imageId`.

## Decision Log
- Reconcile scope: defaulted to `platform.ops`, no new scope — confirmed by Dan; fleet-wide nature documented.
- `pr_post_{n}.json`: excluded, lives in `/tmp`.
- Sessions (5a/5b): deferred pending signing-design decision; not planned.
- Ops `PATCH` fence: `services` and `imageId` refused; `repos` stays allowed (the audit's stated ops use).

## Tasks
| Task | Repo | Title | Deps | HITL |
|---|---|---|---|---|
| 1.1 | shipwright | fix: sweep every review artifact in state/reviews | — | |
| 2.1 | agent | feat: log-only same-origin check for console requests | — | |
| 2.2 | agent | feat: enforce the console same-origin check | 2.1@deployed | ⚠ |
| 3.1 | agent | feat: let platform.ops call POST /agents/reconcile | — | |
| 3.2 | deployment config | chore: move service keys off the full-admin scope | 3.1@deployed | ⚠ |
| 4.1 | agent | feat: runtime token policy table and drift test | — | |
| 4.2 | agent | feat: apply the runtime token policy in log-only mode | 4.1 | |
| 4.3 | shipwright | feat: declare runtime token rules for coding routes | 4.2@deployed | |
| 4.4 | agent | feat: enforce the runtime token policy | 4.3@deployed | ⚠ |
| 4.5 | agent | fix: refuse services and imageId for ops PATCH | — | |

Dependency map: 2.1 → 2.2; 3.1 → 3.2; 4.1 → 4.2 → 4.3 → 4.4; 1.1 and 4.5 independent.

## Breaking change safety
- 2.2 and 4.4 are the only enforcement steps; each depends on its log-only predecessor and is HITL-held so a human reads the log first.
- 4.5 narrows ops on one route; no ops key exists in production, so no caller breaks. Safe standalone: yes.
- 3.1 widens access (additive). 3.2 swaps credentials; it requires the call-set enumeration below before narrowing.
- 1.1 only deletes more files older than the retention window; staged PRs are still kept. Safe standalone: yes.

## Sufficiency claims (3.2)
"`platform.read` is enough for metrics and the task store" is documented but unverified for the deployed versions. 3.2 must enumerate each client's calls with `file:line`, check each against the handler gate and the ops/read allowlists, and record the table in the PR.

Not carried: the original chart-hook securityContext requirement (hook removed); metrics origin check (no cookie unsafe routes); session lifetime/revocation/asymmetric signing (deferred).

## Pass 2 — 2026-12-15 — specs 1 (feature 3 follow-up)

### Why
Enumerating the call sets for 3.2 showed two things:
- The release tool does more than reconcile with its key: it also re-resolves account images, and `POST /accounts/{accountId}/images/{imageId}/re-resolve` is admin-or-owner only. A `platform.ops` key gets 403 there.
- A task status of `deployed` did not mean the 3.1 change was running: the admin package pinned by the deployment's admin image predates it.

### Call sets
Checked against the deployed versions' code (platform package 5.14.0, admin 2.14.0, metrics 2.12.0, task store 2.10.0). Metrics and task-store paths are in `app-vitals/shipwright`.

| Client | Call | Where | Handler gate | Allowlist result |
|---|---|---|---|---|
| Metrics (`platform.read`) | `GET /accounts` | `metrics/src/lib/accounts-client.ts:213` | admin or platform | pass |
| | `POST /principals/lookup` | `accounts-client.ts:196` | admin or platform | pass (read POST) |
| | `GET /agents/all/cron-runs/stats` | `metrics/src/lib/admin-metrics-client.ts:283` | admin or platform | pass |
| | `GET /agents/all/cron-runs/adherence-summary` | `admin-metrics-client.ts:293` | admin or platform | pass |
| | `GET /agents/all/cron-runs/dev-task-adherence?itemRuns=all` | `admin-metrics-client.ts:304` | platform allowed for this form | pass |
| | `GET /agents`, `GET /agents/{id}/crons` (no caller found) | `accounts-client.ts:190,339` | read | pass |
| Task store (`platform.read`) | `GET /agents/{id}` | `task-store/src/auth.ts:239` | admin, member or platform | pass |
| | `GET /principals/by-email` | `task-store/src/owner-sync.ts:35` | admin or platform | pass |
| | `POST /account-lookup/by-repos` | `task-store/src/account-lookup.ts:71` | admin or platform | pass (read POST) |
| Release tool (`platform.ops`) | `POST /agents/reconcile` | release tool | admin only until 5.17.0 | fails until the admin is bumped |
| | `GET /accounts`, `GET /accounts/{id}/images` | release tool | admin or platform | pass |
| | `POST /accounts/{id}/images/{imageId}/re-resolve` | release tool | admin or owner | fails until 5.1 |

### Design
- **5.1:** add the re-resolve route to `PLATFORM_OPS_ROUTES` and widen that one handler to admin, `platform.ops` or the account owner. Every other account write stays admin-or-owner; `platform.read` and agent tokens stay 403.
- **3.2 (narrowed):** metrics and task-store keys only. No code dependency: every call passes at the deployed versions.
- **5.2:** move the release tool's key to `platform.ops` once the running admin contains both 3.1 and 5.1.
- The platform package bump in `app-vitals/shipwright` is left to the existing automated bump; no task.

### Tasks
| Task | Repo | Title | Deps | HITL |
|---|---|---|---|---|
| 3.2 | deployment config | chore: narrow the metrics and task-store keys to platform.read | — | ⚠ |
| 5.1 | agent | feat: let platform.ops re-resolve account images | — | |
| 5.2 | deployment config | chore: move the release tool key to platform.ops | 3.1@released, 5.1@released | ⚠ |

Dependency map: 3.2 independent; 3.1 → 5.2; 5.1 → 5.2.

### Breaking change safety
- 5.1 only widens access. Safe to deploy standalone: yes.
- 3.2 and 5.2 swap scopes; each depends on the enumeration above. 5.2 must not run before the running admin contains both changes.

### Decision Log
- `platform.ops` for re-resolve, no new scope. An ops key can then adopt new content behind an already registered image tag, which changes what code agents run; it cannot choose the image or tag. 4.5's refusal of `services` and `imageId` is unchanged.
- 3.2 split so the two keys that are ready are not held behind the release tool's.
