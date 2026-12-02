# Agent token capability split

## Problem

An agent has one kind of API token, and the runtime and the model's process share it.

- The runtime holds the agent's API token in its pod env and uses it to read `GET /agents/:id/config`, which returns the agent's decrypted env: the GitHub App private key and the other runtime-only secrets.
- The model's process (`claude -p`) receives the same token, because skills use it to call the admin API (read the agent's policy, manage its crons, and so on). Anything the model can do with that token, a prompt injection can do too.
- With that token the model can read the decrypted config, mint additional agent tokens (`POST /agents/:id/tokens` checks only that the route's agent matches the token's agent), overwrite its own env (there is no reserved-key list, and config sync applies bundle env over the pod's own env), widen its own tool permissions, and register a remote plugin marketplace.

Hiding the runtime's env from the model (a separate change) is not enough while the model holds a token that can fetch it back.

## Goals

- Two token kinds: **runtime** (full access to the agent's own config, as today) and **tools** (what skills legitimately need, and nothing that exposes secrets or escalates).
- The model's process only ever holds a tools token. Skills keep working with no changes: they read `SHIPWRIGHT_AGENT_API_KEY`, which carries the tools token in the model's process.
- Existing agents keep working throughout. Rollout is additive, with a fallback, and the fallback is removed only after a human confirms every agent has a tools token.

## Tools-token policy

| Area | Tools token |
|---|---|
| `GET /agents/:id/config` | allowed, with `env` omitted |
| Token create, list, revoke | 403 |
| Env write (POST, PATCH, DELETE under `/envs`) | 403 |
| Tool patterns (`/tools` POST, PATCH, DELETE) | 403 |
| Plugins and marketplaces (POST, PATCH, DELETE) | 403 |
| Cron create and patch | allowed, but `preCheck` must be a `plugin:script` name |
| Reads: masked envs, crons, cron runs, tools, plugins, marketplaces | allowed |
| Everything else | unchanged |

Runtime tokens, admin keys, platform keys and session callers are unchanged. Many routes (agent patch, repos, templates, provision, github-sync, chat credentials) already reject non-admin bearers and stay that way.

## Delivery

The runtime keeps the pod's existing token, which becomes the `runtime` kind. Admin mints a separate `tools` token per agent and stores it encrypted in the agent's env bundle as `SHIPWRIGHT_AGENT_TOOLS_API_KEY`. When it spawns the model's process, the runtime gives the child that value under the name `SHIPWRIGHT_AGENT_API_KEY` and strips the runtime token. No pod Secret rotation or restart is needed; existing agents are covered by an idempotent backfill.

## Non-goals

- A separate `/envs` surface for agent-editable env (tools tokens cannot write env at all for now).
- Reviewing what the agent-admin skill should be able to manage on its own.
- Rotating the runtime token.

## Success criteria

- A tools token gets 403 on every denied route above and receives no `env` from `/config`; a runtime token behaves as before.
- Every agent has an active tools token and the model's process sees only that token.
- Skills that read `/config` for policy and methodology keep working.
