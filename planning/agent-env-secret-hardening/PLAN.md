# Plan: agent-env-secret-hardening

Repo: `app-vitals/agent`. Spec: `planning/agent-env-secret-hardening/PRODUCT-SPEC.md`.

## Pass 1 — 2026-12-02 — specs 1

### Design

Three independent changes at the three places the model can reach runtime secrets.

**Business logic / runtime**

- **Env filter (denylist).** New shared module `lib/child-env.ts` exports `RUNTIME_ONLY_ENV_VARS`, `CHILD_ALLOWED_SECRET_ENV_VARS` and `buildChildEnv(env, extra?)`. `buildChildEnv` copies the given env, removes every `RUNTIME_ONLY_ENV_VARS` key, then layers `extra` (the per-run override point `claude.ts` already has). A denylist, not an allowlist, because operators define arbitrary per-agent env vars that skills read directly; an allowlist would silently break them.
  - Runtime-only: `GH_APP_PRIVATE_KEY`, `GH_APP_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`, `SLACK_APP_TOKEN`, `SLACK_CLIENT_SECRET`, `SHIPWRIGHT_ADMIN_API_KEYS`, `SHIPWRIGHT_ENCRYPTION_KEY`, `SHIPWRIGHT_SESSION_SECRET`, `SHIPWRIGHT_ADMIN_VAPID_PRIVATE_KEY`, `SHIPWRIGHT_ADMIN_PUSH_WEBHOOK_TOKEN`, `SHIPWRIGHT_CHAT_PUSH_WEBHOOK_TOKEN`, `SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN`, `SLACK_ADMIN_TOKEN`, `GOOGLE_CLIENT_SECRET`. Task 1.2 confirms the final split against each entry's real consumers.
  - Child-allowed (skills use them): `SHIPWRIGHT_TASK_STORE_TOKEN`, `SHIPWRIGHT_AGENT_API_KEY`, `SHIPWRIGHT_CHAT_SERVICE_TOKEN`, `SLACK_BOT_TOKEN`, `GH_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN` (the shipped task-store skill still mints scoped tokens with it; move it to runtime-only once that skill changes).
  - Classification test: every `SECRET_ENV_VARS` entry (`lib/secret-env-vars.ts`) must appear in exactly one of the two lists, so adding a secret forces a decision.
  - Applied at two spawn points: `_spawnOnce` in `runtime/claude.ts` (replacing the `SENTRY_DSN`-only strip, which stays) and the preCheck spawn in `runtime/cron-handler.ts`. Both previously passed `process.env` wholesale.
- **Non-dumpable.** New `runtime/process-hardening.ts` exports `makeProcessNonDumpable()`, calling `prctl(PR_SET_DUMPABLE, 0)` through `bun:ffi` on `libc.so.6`. Called first thing in `runtime/entrypoint-main.ts` and in `index.ts` (the agent-server child), because both processes hold secrets. A failure throws, so the process exits before it loads any secret. Verified on a pod: a same-uid child gets "Permission denied" on the parent's `/proc/<ppid>/environ` and `fd`; this needs no root and no namespaces.

**APIs**

- `runtime/health.ts` drops the `GET /cron` and `POST /cron` handlers. `GET /health` is unchanged. Crons keep running through the in-process scheduler (`runtime/boot.ts`) and admin's run-now stamp (`runtime/cron-run-now.ts`), neither of which uses HTTP.

**Views/UX, DB**: none.

### Test reasoning

- **unit**: `buildChildEnv` behavior; classification test; `makeProcessNonDumpable` call (ffi injected).
- **integration**: spawn a real child through the helper and assert its environment.
- **smoke**: spawn a same-uid child from a non-dumpable parent that tries `/proc/<ppid>/environ` and `fd`; `GET /health` still 200 and `/cron` 404 against the health server.

### Complexity risks

- `startHealthServer(port, cronDeps?, clock?, graceMs?, sentryClient?)` is exported by `@app-vitals/agent-runtime`. No consumer in this repo, `shipwright`, `vitals-os` or `specialists` imports it, but the `shipwright consumer compat` check must pass before the parameter is dropped.
- `bun:ffi` needs `libc.so.6`; present in the runtime image, so smoke-test it in CI.
- A non-dumpable process can't be attached to by `strace` or `gdb`. Accepted.

### Breaking Change Scan

- `POST /cron` removal: no callers found in `agent`, `shipwright`, `vitals-os` or `specialists`, including charts and scripts. An external operator script posting to a pod is invisible to grep. Safe to deploy standalone: yes for in-repo consumers; flagged in the task for the release notes.
- Child env: the denylist removes variables from the child only; operator env vars are untouched. Safe to deploy standalone: yes.
- Non-dumpable: no interface change. Safe to deploy standalone: yes.

### Tasks

| Task | Title | Layer | Hours | Complexity | Model | Depends on |
|------|-------|-------|-------|------------|-------|------------|
| agent-env-secret-hardening-1.1 | fix: remove unauthenticated POST /cron route from the health server | API | 2 | 3 | sonnet | — |
| agent-env-secret-hardening-1.2 | fix: strip runtime-only secrets from the claude and preCheck spawn env | Shared | 3 | 4 | sonnet | 1.1 |
| agent-env-secret-hardening-1.3 | feat: make secret-holding runtime processes non-dumpable | Background | 3 | 4 | sonnet | — |

### Dependency Map

```
[START]
  ├─ agent-env-secret-hardening-1.1: remove POST /cron (no deps)
  │     └─ agent-env-secret-hardening-1.2: child env denylist (needs 1.1; both touch runtime/cron-handler.ts)
  └─ agent-env-secret-hardening-1.3: non-dumpable processes (no deps)
```

1.2 waits for 1.1 only to avoid conflicting edits in `runtime/cron-handler.ts`; it is not a functional dependency. 1.3 is independent.

### Not carried

- "Split AgentToken by capability" and "in-memory secret store": deliberately out of this pass; see Follow-ups.

### Follow-ups (not queued)

1. **Token split.** Add a `kind`/`scope` to `AgentToken` (`admin/prisma/schema/schema.prisma`) so a tools token cannot `GET /agents/:id/config` while a runtime token can. Until this lands the model still holds an agent API key that can fetch the decrypted config, including runtime-only secrets, so this pass narrows but does not close the path to the GitHub App key. This is the next task to plan.
2. **In-memory secret store.** Keep runtime-only secrets out of the runtime's `process.env`. Skipped: it touches about 110 `process.env` readers and the entrypoint-to-`index.ts` handoff.
3. **MCP spike.** Move credentialed calls (task store, Slack, Sentry, admin, Vitals OS) behind an MCP server so the model never holds those tokens. Start by reading what the existing MCP server exposes.
4. **Agent self-edit.** The agent-admin skill lets the agent edit its own env, tool permissions and crons with its agent API key; review whether that should stay.

### Decision Log

- Denylist, not allowlist, for the child env: operator-defined env vars are read by skills; an allowlist would break them silently. Confirmed in chat.
- No in-memory secret map in this pass: large refactor of boot-critical config readers for protection against a future bug class; non-dumpable plus the shared spawn filter cover today's paths. Confirmed in chat.
- `POST /cron` is removed, not authenticated: no caller found in any repo. Confirmed in chat.
- 1.2 depends on 1.1 purely to avoid merge conflicts in `runtime/cron-handler.ts`.
