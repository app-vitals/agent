# Plan: broker-denied-context

Error-patrol follow-up: denied git requests at the credential broker reach Sentry, one family from a test fixture and one from an unknown caller.

## Pass 1

### Findings (Sentry, 2026-12-25)

- VITALS-OS-BY (`denied: GET git /beta/widgets/info/refs`, 87 events, last 2026-12-24 23:41, three agents including the one running this plan): the signed-push integration test (`runtime/credential-broker-signed-push.integration.test.ts`, the "several orgs" block) points `origin` at `https://github.com/beta/widgets`; its comment says the trailing `git fetch` has "no server behind it". Only `acme/widgets` is mapped to a local bare repo (`url.<bare>.insteadOf`), so before the fix an agent running the suite in its sandbox sent the `beta/widgets` fetch to the real broker, where it was denied. The fix is already on main: the "several orgs" runner passes `fixtureGitEnv(["acme/widgets", "beta/widgets"])` (`runtime/credential-broker-signed-push.integration.test.ts:368`) and the test asserts `not.toContain("git fetch origin failed")` (`:397`). Events can therefore still come from an older image or another test.
- VITALS-OS-BW (`denied: GET git /pyenv/pyenv.git/info/refs`, 313 events, last 2026-12-25 05:14, still active; agents cmu36 66, cmqgf 33, the rest elsewhere): source unknown. `mise install python@3.12` downloads a prebuilt Python and never touches pyenv (tested), and no repo references pyenv. The audit line records only route, method, path, decision, status, duration, so nothing says what made the request.
- The older denied families (openai/plugins, squadron, three one-off clones) stopped on 2026-12-22 and are left alone.
- Test processes need no Sentry credentials: the broker, running in the agent pod, reports; test processes cannot report because the shared init returns nothing under `NODE_ENV=test`.

### Design

- **1.1 (test fix): already on main, dropped.** The "several orgs" runner maps both orgs to the bare repo and asserts no fetch failure (`runtime/credential-broker-signed-push.integration.test.ts:368`, `:397`). If VITALS-OS-BY keeps firing after fixed images deploy, find the other test or the older image that sends `GET /beta/widgets/info/refs`; no task is filed for it now.
- **1.2 (caller context, remaining delta):** #976 already shipped the `agent_run`/`ua` audit fields and Sentry tags (`sanitizeAgentRun`/`AGENT_RUN_PATTERN`, `runtime/credential-broker.ts:154-205`) and a global `http.<broker-url>.extraHeader` carrying `X-Agent-Run-Id` (`applyGitBrokerRewrite`, `runtime/credential-broker-git.ts:194-258`, fed `runId: process.env.SHIPWRIGHT_AGENT_ID` at `runtime/boot.ts:941`). Two gaps remain. (a) `x-agent-run-id` is not in `BROKER_DROP_REQUEST_HEADERS` (`runtime/credential-broker.ts:122`), so the forwarding loop (`:306-311`) sends it to github.com; add it to the set and test it is not forwarded upstream. (b) The value is the agent id, not a run id, and the global config is written once per process and shared by concurrent cron and Slack runs, so it cannot identify a run. Carry a real per-run id in the child process env instead: `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` with key `http.<broker-url>.extraHeader` and value `X-Agent-Run-Id: <id>`, appended after any existing entries. A per-session header stacks on a global one: git sends both, `req.headers.get` joins them as `a, b`, that fails `AGENT_RUN_PATTERN`, and `agent_run` is silently dropped. Single chosen approach: remove the global header path (stop passing `runId` in `boot.ts`, and drop the header write and its stale-key sweep in `applyGitBrokerRewrite`), so the per-session header is the only source. Test that exactly one valid id reaches the broker (a git request through the broker yields one `X-Agent-Run-Id` and a populated `agent_run`), alongside the not-forwarded test.
- Not in scope: allowlisting pyenv (wait for the first denial that names a run), and anything for the families that stopped.
- After deploy: use `agent_run`/`ua` on the next VITALS-OS-BW events to identify the caller, then decide fix or allowlist; VITALS-OS-BY should stop once fixed images deploy, otherwise look for an older image or another test.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| broker-denied-context-1.2 | — | |

Safe to deploy standalone: yes (an additive audit field and header; the global header path is replaced by the per-session one in the same change).

### Decision Log

- Context fields go on tags, not the fingerprint, so the issue does not split per run.
- Run id travels as a request header set by the runtime because the broker is a separate process and cannot see the caller.
- The header is set per session via child-env `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` (`http.<broker-url>.extraHeader`), not via `applyGitBrokerRewrite`'s `git config --global`: global config is written once per process and shared by concurrent cron/Slack runs, so it cannot identify a single run.
- `x-agent-run-id` is added to `BROKER_DROP_REQUEST_HEADERS` because the broker forwards every header not on that list; without it the run id would leak to github.com.
- Task 1.1 was dropped: it already shipped on main before this plan merged.
- The global header path is removed rather than reset with an empty-value `extraHeader` entry, so there is one source of the header and no stacking.