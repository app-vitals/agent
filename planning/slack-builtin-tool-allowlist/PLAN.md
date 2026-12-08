# Plan: slack-builtin-tool-allowlist

Home repo: app-vitals/agent. Spec: PRODUCT-SPEC.md.

Status: shipped. This is a record of what landed, not a work plan; no tasks remain.

## Shipped

- #636 (`fix: reject an empty tool allowlist on the built-in Slack entry`):
  - `validateSlackToolAllowlist` (`admin/src/mcp-builtin-slack.ts`) rejects an empty list (422) on create.
    An update that does not touch the allowlist passes `allowEmpty`, so an existing inert entry is not blocked.
  - The built-in Slack form (`admin/src/admin-ui-mcp-servers.ts`) pre-checks all tools on add and the legend
    reads "at least one required; unchecked tools are not exposed".
  - The card flags an existing empty built-in entry as "inert: no tools allowed".
- #637 (`fix: log when the proxy skips a tokenless Slack builtin or a backend exposes zero tools`):
  - `toBackendConfigs` (`runtime/mcp-proxy-admin-registry.ts`) logs a warning (entry name only) when a built-in
    Slack entry is dropped for a missing bot token.
  - `connectBackend` (`runtime/mcp-proxy.ts`) logs when a backend exposes zero tools.

## Decision Log
- Empty allowlist on built-in Slack: reject (fail closed) over allow-all. stdio/http semantics are unchanged.
- Card warning for a missing SLACK_BOT_TOKEN is not added: admin cannot see the agent runtime env; the runtime log covers it.
