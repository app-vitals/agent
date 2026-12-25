# Plan: broker-signed-push-reason

Error-patrol follow-up: failed signed pushes reach Sentry without a reason, so expected failures cannot be told from real broker problems.

## Pass 1

### Findings

- Sentry VITALS-OS-BX (`credential broker signed-push-failed: POST signed-push /`): 39 events from 2026-12-13 to 2026-12-25, one agent. The event carries only `route=signed-push` and `status=200`.
- `runtime/credential-broker-sentry.ts` reports failed signed pushes deliberately (error level) so policy gaps are visible without reading pod logs. The agent itself already receives the real failure as stderr with exit code 1.
- `handleSignedPush` (`runtime/credential-broker-signed-push.ts`) calls `onAudit({ target, outcome: "failed" })` when the push runner throws. The causes that reach it: too many signed pushes in progress, timeout, worker crash, or the worker returning `ok: false` with a git message (for example a rejected push or an auth failure). The missing-token and non-GitHub-remote cases return before the runner and are not audited as failed.
- The audit line (`runtime/credential-broker.ts`) has `target` and `outcome` only, and the Sentry reporter groups by route, method, path pattern and decision, so every cause lands in one issue.

### Design

- Classify a failed push into a fixed enum in `credential-broker-signed-push.ts`: `busy` (too many in progress), `timeout`, `worker-crash`, `rejected` (git reports a rejected or non-fast-forward push, protected branch, or "failed to push some refs"), `auth` (401/403, bad credentials, permission denied), `other`. Classification looks at the runner error message and returns only the enum value; no message text is copied into the audit.
- `onAudit` carries `reason`; the broker audit line includes `reason` for failed pushes (`runtime/credential-broker.ts`).
- The Sentry reporter (`credential-broker-sentry.ts`) adds a `reason` tag and appends it to the fingerprint for failed pushes, so each cause is its own issue. It also adds `reason` to the repeat-window key (currently `scope method pattern decision`), so a `busy` warning cannot suppress a later `auth` or `worker-crash` error within the 60s window and repeat counts stay with the right cause. `busy` and `rejected` report at warning level; `timeout`, `worker-crash`, `auth` and `other` stay at error.
- No change to what the agent receives: exit code and stderr are unchanged. Redaction is unchanged.
- Release: this is an `app-vitals/agent` runtime change, so it ships through that repo's release and a downstream bump; nothing is built downstream here.
- After deploy and a few days of data: decide per reason whether anything else needs a fix, and resolve or close VITALS-OS-BX.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| broker-signed-push-reason-1.1 | — | |

Safe to deploy standalone: yes (additive audit field and tags; a new fingerprint splits the existing issue).

### Decision Log

- Enum-only reason, never message text, to keep the redacted audit contract.
- Expected failure causes (`busy`, `rejected`) drop to warning; the rest stay errors (proposed to Dan and approved with the plan).
