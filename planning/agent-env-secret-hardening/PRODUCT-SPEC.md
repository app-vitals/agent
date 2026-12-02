# Agent env-secret hardening

## Problem

The agent runtime hands the model's process (`claude -p`) more authority than the work needs.

- The child inherits the runtime's whole environment (`{ ...process.env }`), including secrets that only the runtime should hold: the GitHub App private key and client secret, the Slack signing, app and client secrets, admin keys, and the encryption key.
- The config sync copies admin-stored secrets into the runtime's `process.env` every 60 seconds, so they are inherited too.
- The runtime and the model run as the same uid in one container, so the model can read `/proc/<runtime-pid>/environ`.
- The health server on port 3459 listens on all interfaces and serves an unauthenticated `POST /cron`. It runs a caller-supplied `preCheck` script with the runtime's full environment, and starts a Claude run with a caller-supplied prompt. Nothing in the repo or in the specialists repo calls it; crons run through the in-process scheduler and admin's run-now stamp.

Why it matters now: a GitHub App that must be installable on several customer orgs has to be public. Anyone can then install it, and whoever holds its private key can mint tokens for every installation. The key must not be reachable from the model's process.

## Goals

- The model's process never receives runtime-only secrets in its environment.
- The model cannot read the runtime's environment or file descriptors through `/proc`.
- No endpoint on the agent lets a caller run scripts in, or inherit, the runtime's environment.

## Non-goals (follow-ups, see PLAN.md)

- Splitting agent API tokens by capability so the model's token cannot read the config bundle.
- Keeping runtime-only secrets out of `process.env` through an in-memory store.
- Moving credentialed API calls behind an MCP server.

## Scope

1. Remove `POST /cron` (and `GET /cron`) from the health server.
2. One shared helper builds the environment for the Claude spawn and the cron preCheck spawn: a denylist of runtime-only secrets, with a test that forces every known secret to be classified.
3. The runtime process and the `index.ts` agent-server process set themselves non-dumpable at startup and refuse to boot if that fails.

## Success criteria

- A `claude -p` spawn's environment contains no runtime-only secret; a test fails if a new `SECRET_ENV_VARS` entry is unclassified.
- A same-uid child process cannot read its parent's `/proc/<ppid>/environ` or `fd`; a smoke test proves it.
- The health server answers `GET /health` only; `/cron` returns 404.
- Existing operator-defined env vars (for example tool API keys) still reach skills.
