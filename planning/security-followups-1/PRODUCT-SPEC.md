# Security follow-ups: retention, console origin check, token scopes — Product Specification

**Session**: security-followups-1
**Status**: Corrected after review of the original draft against the code
**Target repos**: `app-vitals/agent` (home), `app-vitals/shipwright`, plus one deployment-config task

## Goal

Tighten four controls left partly done by the platform security audit **without limiting what agents can do**. Where a control could break a legitimate caller, it ships in log-only mode first and is enforced after the log is clean.

## Corrections to the original draft

- `pr_post_{n}.json` is written to `/tmp`, not `state/reviews/`. It is short-lived by design and is not a retention gap.
- The chart's post-upgrade reconcile hook has been removed (startup reconcile in admin replaced it). The only remaining caller of `POST /agents/reconcile` is a release tool holding a full-admin key.
- The metrics dashboard has no cookie-authenticated unsafe routes; the origin check applies to the admin console only.
- `platform.ops` is the scope of a platform-operations agent (ask, repo scope fixes, cron edits, chat tokens). It stays; it is not stripped of configuration routes. One route is too broad: `PATCH /agents/{id}` lets ops set `services` and `imageId`, which choose what code an agent runs.
- Session lifetime, revocation and asymmetric signing (original features 5a and 5b) are deferred. The audit's earlier phase narrowed the key metrics uses to call admin; separate-secret versus asymmetric signing for dashboard sessions is an open design decision.

## Features

### 1. Review-file retention covers every review artifact
The sweep deletes every per-PR file the review skill writes under `state/reviews/` once older than `reviewRetentionDays`: `PR_REVIEW_{n}.md`, `pr_review_{n}.json`, `pr_{n}_reviewer_{type}.json`, `pr_{n}_verifier.json`, `pr_{n}.diff`, `pr_{n}_files.txt`, `pr_{n}_claude_md.md`. One explicit anchored pattern, no wildcard. The PR number is still extracted, so the staged-PR exception applies to every file; a staged lookup failure still deletes nothing. `reviewRetentionDays: 0` still disables the sweep.
- A content test fails if the review skill writes a per-PR file under `state/reviews/` that the pattern does not match.
- Files that do not belong to a PR are never deleted.

### 2. Same-origin check on state-changing console requests
Cookie-authenticated POST/PUT/PATCH/DELETE on the admin console are allowed when `Sec-Fetch-Site` is `same-origin` or `none`, or `Origin` matches the service's public origin; otherwise 403. Bearer-token requests and the OAuth callback are exempt. Ships behind a mode setting: `log` (default; logs what would be refused, with the header values and route), then `enforce`. The decision for requests with neither header is made from the log-only data.

### 3. Reconcile for a non-admin key
`POST /agents/reconcile` accepts a `platform.ops` key (no new scope). It is fleet-wide and, in per-agent identity mode, can migrate agent identities; docs say so. The audit trail names the real caller. Separately, the deployment's release tool, metrics service and task store move from full-admin keys to `platform.ops` / `platform.read` after their call sets are enumerated and verified.

### 4. Runtime tokens are deny-by-default
Runtime-kind agent tokens move from a denylist to an explicit allowlist like tools-kind tokens. Every route (including extension routes) declares its runtime policy, and a drift test fails when the runtime's admin client calls a route that is not in the table. Ships log-only first, then enforced. Every existing denylist entry stays denied; tools-token behavior is unchanged. `platform.ops` keeps its allowlist, but `PATCH /agents/{id}` refuses `services` and `imageId` for ops callers.

## Out of scope
Session lifetime caps, revocation and asymmetric signing; per-form CSRF tokens; egress policies; broker routes; changing `platform.ops` into a read-only scope.

## Priorities and sequence
1 and 3's code task are independent. 4 runs table, then wiring in log-only mode, then the coding extension's declarations, then a human-held enforce step. 2 follows the same log-only then enforce pattern.
