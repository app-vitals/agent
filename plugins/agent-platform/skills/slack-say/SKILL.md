---
name: slack-say
description: >
  Post a one-line progress update into the Slack thread or channel a run started
  from. Use exactly at stage boundaries of long-running work — e.g. finishing
  discovery, starting implementation, opening a PR, entering a fix loop — so a
  human watching Slack can see the run is alive and where it is. Do NOT use for
  chatter, for every small step, or as a substitute for the agent's final
  response — it is a best-effort ping, not the answer. Triggers on: multi-step
  skills or tasks that run long enough a human might wonder if they stalled, or
  when the user mentions "post progress to Slack", "slack-say", or "progress
  ping". Calls the MCP proxy tool `mcp__proxy__slack__post_message` directly.
---

# slack-say — Skill

Post a single-line progress message into the Slack thread (or channel) a run started
from, so a human watching a long-running task can see it is still moving.

There is no script. Call the proxy's Slack tool directly.

---

## When to use this

- **One line at each stage boundary** of long-running work — e.g. "starting
  implementation", "opening PR #123", "CI failed, retrying fix (2/6)". A stage boundary is
  a transition between the major phases of a task/skill, not every tool call.
- **Never for chatter.** Do not narrate routine tool calls or intermediate reasoning.
- **Never as a replacement for the final response.** The calling task/skill still owes
  the user its normal end-of-run summary.

---

## Invocation

Call `mcp__proxy__slack__post_message` with explicit arguments:

| Argument | Value |
|---|---|
| `channel` | the value of the `SLACK_CHANNEL_ID` env var |
| `thread_ts` | the value of the `SLACK_THREAD_TS` env var; omit when unset |
| `text` | the one-line progress message |

Read both env vars first (for example `echo "$SLACK_CHANNEL_ID" "$SLACK_THREAD_TS"` in Bash). The
tool has no implicit defaults: `channel` and `thread_ts` are always passed explicitly.

- **Slack-triggered runs** (DM or @mention) have both set, so the message replies in the thread.
- **Cron runs** have `SLACK_CHANNEL_ID` but never `SLACK_THREAD_TS`, so the message posts to the channel.

---

## No channel / failure behavior

- **`SLACK_CHANNEL_ID` empty or unset** → skip the post and continue. Do not call the tool, do not
  ask the user, do not fail the step. This is the expected path for local/non-Slack runs.
- **The tool returns an error** (rate limit, channel denied by policy, Slack error) → continue.
  A progress ping never blocks the calling step.

---

## Requirements: proxy tools and `allowedTools`

The tool lives on the MCP proxy's built-in Slack backend, which exposes `post_message`,
`read_thread`, `read_channel`, `add_reaction`, `remove_reaction`, `lookup_user`, `list_channels`,
`upload_file` and `open_dm` as `mcp__proxy__slack__{tool}`. See `docs/mcp-proxy.md`.

An agent whose skills post to Slack needs `mcp__proxy__slack__post_message` in its allowed tools
(an enabled `AgentTool` row; `mcp__slack__post_message` is rewritten to the proxy namespace at
runtime). The Slack entry's `toolAllowlist` is the proxy-side filter only and does not add to
`allowedTools`; both must permit the tool. A skill that needs more Slack tools lists each one.

---

## Reference

- Tool backend: `runtime/slack-mcp-tools.ts`
- Env var reference: `docs/configuration-agent.md`
