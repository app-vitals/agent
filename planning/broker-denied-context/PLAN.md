# Plan: broker-denied-context

Error-patrol follow-up: denied git requests at the credential broker reach Sentry, one family from a test fixture and one from an unknown caller.

## Pass 1

### Findings (Sentry, 2026-12-25)

- VITALS-OS-BY (`denied: GET git /beta/widgets/info/refs`, 87 events, last 2026-12-24 23:41, three agents including the one running this plan): the signed-push integration test (`runtime/credential-broker-signed-push.integration.test.ts`, the "several orgs" block) points `origin` at `https://github.com/beta/widgets`; its comment says the trailing `git fetch` has "no server behind it". Only `acme/widgets` is mapped to a local bare repo (`url.<bare>.insteadOf`), so when an agent runs the suite in its sandbox the `beta/widgets` fetch goes to the real broker and is denied.
- VITALS-OS-BW (`denied: GET git /pyenv/pyenv.git/info/refs`, 313 events, last 2026-12-25 05:14, still active; agents cmu36 66, cmqgf 33, the rest elsewhere): source unknown. `mise install python@3.12` downloads a prebuilt Python and never touches pyenv (tested), and no repo references pyenv. The audit line records only route, method, path, decision, status, duration, so nothing says what made the request.
- The older denied families (openai/plugins, squadron, three one-off clones) stopped on 2026-12-22 and are left alone.
- Test processes need no Sentry credentials: the broker, running in the agent pod, reports; test processes cannot report because the shared init returns nothing under `NODE_ENV=test`.

### Design

- **1.1 (test fix):** in the "several orgs" tests add an `insteadOf` mapping for `https://github.com/beta/widgets` to the local bare repo (same `GIT_CONFIG_*` mechanism already used for `acme/widgets`), so the trailing fetch never leaves the machine. Check that no other test in the file or neighbours issues a real git request.
- **1.2 (caller context):** add two non-secret, bounded fields to the broker audit line and the Sentry tags (not the fingerprint): `agent_run` taken from a request header `X-Agent-Run-Id` (validated to `[A-Za-z0-9_-]{1,64}`, dropped otherwise) and `ua` (the first product token of `User-Agent`, lowercased, `[a-z0-9._-]{1,32}`, dropped otherwise). The runtime-side git setup that points git at the broker (`credential-broker-git.ts`, wired from `boot.ts`) adds `http.extraHeader` carrying the current run or session id for broker URLs. No header values other than these two sanitized fields are ever logged, and no secret is added.
- Not in scope: allowlisting pyenv (wait for the first denial that names a run), and anything for the families that stopped.
- After deploy: use `agent_run`/`ua` on the next VITALS-OS-BW events to identify the caller, then decide fix or allowlist; resolve VITALS-OS-BY once 1.1 ships.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| broker-denied-context-1.1 | — | |
| broker-denied-context-1.2 | — | |

Safe to deploy standalone: yes (a test-only change; an additive audit field and header).

### Decision Log

- Context fields go on tags, not the fingerprint, so the issue does not split per run.
- Run id travels as a request header set by the runtime because the broker is a separate process and cannot see the caller.
