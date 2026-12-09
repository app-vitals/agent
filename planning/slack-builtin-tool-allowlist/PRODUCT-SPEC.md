# Built-in Slack entry: tool allowlist and silent-skip fixes

## Problem
An agent with the built-in Slack MCP entry and an empty tool allowlist exposes zero Slack tools,
while the admin form says "none checked = all tools". Separately, the built-in entry is silently
dropped when the agent has no bot token. Both fail with no error, so the proxy simply reports an
empty tool list.

## Goals
- An empty allowlist on a built-in Slack entry can no longer be saved (fail closed).
- Existing empty entries are visibly flagged as inert.
- The runtime logs when a built-in entry is dropped (no token) or exposes no tools.

## Success Criteria
- Creating or updating a built-in Slack entry with no tools returns 422.
- The form pre-checks all tools and its legend no longer claims "all tools".
- A proxy sync that drops or empties a built-in entry logs a warning naming the entry (no secrets).
