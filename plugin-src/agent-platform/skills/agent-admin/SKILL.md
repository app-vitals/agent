---
name: agent-admin
description: >
  Read an agent's config and runs, and manage its own cron jobs, via the platform admin API.
  Use to inspect your agent's configuration, check cron and run status, or create, update,
  enable or delete your own crons.
---

# Agent Admin — Skill

Use this skill to read your agent's config and runs and to manage its own cron jobs through
the admin API.

**Scope boundary:** This skill covers the platform admin API only, through the agent's
tools-kind token. Changes to env vars, tool permissions, plugins, marketplaces, API tokens,
repos, chat credentials and agent lifecycle are made in the admin UI, not from here. Work
specific to an agent's specialty belongs to that specialty's own plugin skills.

---

## Authentication

Calls use the agent's tools-kind token as a Bearer token:

```bash
Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY
```

The token and base URL are in the agent env:

```bash
echo $SHIPWRIGHT_API_URL              # base URL for the admin API
echo $SHIPWRIGHT_AGENT_TOOLS_API_KEY  # this agent's tools-kind token
echo $SHIPWRIGHT_AGENT_ID             # this agent's ID
```

Verify the service is reachable before doing anything:

```bash
curl -sf "$SHIPWRIGHT_API_URL/health"
```

---

## What a Tools Token Can Do

A tools token is limited to its own agent. The admin service returns **403** for any operation
outside this list, including every operation the removed sections of this skill used to cover.

- **Read config without env values.** `GET /agents/{id}/config` returns the bundle with `env: {}` and no GitHub App credentials (only admins, the agent's own runtime token and an agent-scoped key receive them).
- **Manage its own crons.** List, create, update, enable/disable and delete crons on its own agent.
  A `preCheck` must be a `plugin:script` reference; path forms are 403.
- **Read runs.** Cron runs, cron run stats and outcomes for its own agent.
- **Read masked env, tools, plugins and marketplaces** (`GET` only; values are masked or absent).

For anything else (env writes, tool or plugin changes, marketplace changes, API or chat
tokens, repos, agent creation), use the admin UI.

---

## Your Agent Identity

```bash
# Inspect your config bundle (env is empty for a tools token)
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/config" | jq .
```

---

## Cron Jobs

Crons drive autonomous operation. The agent syncs from the API every 60 seconds — changes
take effect without a restart.

### System crons vs. custom crons

System crons (`"system": true` in the list output) are seeded from the agent's specialty
defaults (its `crons` array). Important rules:

- **Cannot be deleted via the API** — the server returns 403. They are recreated on the
  next `reconcile` call.
- **Can be enabled/disabled via `PATCH {"enabled": bool}`** — the enabled-only toggle works
  for both custom and system crons. The enabled state persists across reconcile calls.
- **Content updates go through code** — change the specialty defaults' `crons` array in the
  package that defines the specialty, then call `POST .../crons/reconcile` to apply the new
  definition.

Custom crons (user-created, `"system": false`) can be created, updated, and deleted.

```bash
# List all crons for your agent
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/crons" | jq .

# Create a custom cron (posts to a Slack channel)
curl -sf -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/crons" \
  -d '{
    "schedule": "0 9 * * 1-5",
    "prompt": "Run the morning brief...",
    "channel": "C123456",
    "enabled": true
  }' | jq .

# Create a silent cron with a preCheck script
# preCheck must be "plugin:script" — the script in the named plugin's scripts/ dir.
# If preCheck exits 0 with output: that output becomes the prompt.
# If preCheck exits non-0 or produces no output: the tick is skipped entirely.
curl -sf -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/crons" \
  -d '{
    "schedule": "*/30 * * * *",
    "prompt": "Summarize what changed since the last run",
    "silent": true,
    "preCheck": "my-plugin:check-changes.ts",
    "enabled": true
  }' | jq .

# Update a cron's content — schedule and prompt required together; enabled is optional
curl -sf -X PATCH \
  -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/crons/{cronId}" \
  -d '{
    "schedule": "0 8 * * 1-5",
    "prompt": "Updated prompt text here",
    "channel": "C123456",
    "preCheck": "my-plugin:check-changes.ts"
  }' | jq .

# Enable or disable any cron (custom or system) — enabled-only toggle
curl -sf -X PATCH \
  -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/crons/{cronId}" \
  -d '{"enabled": false}' | jq .

# Clear preCheck (pass null)
curl -sf -X PATCH \
  -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/crons/{cronId}" \
  -d '{"preCheck": null}' | jq .

# Delete a custom cron (system crons cannot be deleted — 403)
curl -sf -X DELETE \
  -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/crons/{cronId}"

# Reconcile system crons — re-seeds from the specialty defaults, preserving per-agent enabled state
curl -sf -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/crons/reconcile" | jq .
# Returns: { "created": N, "updated": N, "deleted": N }
```

**Cron field reference:**

| Field | Required | Description |
|---|---|---|
| `schedule` | Yes | 5-field cron expression (`* * * * *`) |
| `prompt` | Yes | Prompt sent to {% include product-short %} (fallback when preCheck is set) |
| `channel` | One of† | Slack channel ID for output |
| `user` | One of† | Slack user ID (posts as DM) |
| `silent` | No | `true` = run {% include product-short %} but post nothing to Slack |
| `enabled` | No | Default `true`. Patchable via enabled-only or full-content PATCH |
| `preCheck` | No | `plugin:script` only — stdout becomes the live prompt; non-0 exit skips the tick |
| `name` | No | Human-readable label (required for system crons) |

† `channel` and `user` are mutually exclusive. At least one is required unless `silent: true`.

### Cron runs

```bash
# Run history for one cron
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/crons/{cronId}/runs" | jq .

# Stats and outcomes for your agent
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/cron-runs/stats" | jq .
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/cron-runs/outcomes" | jq .
```

---

## Ask Another Agent

Flag: `SHIPWRIGHT_AGENT_ASK_ENABLED=enabled` (chart: `admin.ask.enabled`). The `from>to` pair must
be on `SHIPWRIGHT_AGENT_ASK_ALLOWLIST` (chart: `admin.ask.allowlist`). `from` must be your own
agent ID. `GET /agents/{id}/asks` (audit rows) needs `platform.read`.

```bash
curl -sf -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_API_URL/agents/{targetAgentId}/ask" \
  -d '{"from": "'"$SHIPWRIGHT_AGENT_ID"'", "question": "Which repos do you cover?", "waitMs": 30000}' | jq .
# Returns: { askId, threadId, status: "replied" | "pending", reply? }
```

---

## Platform OpenAPI document (/doc)

Flag: `SHIPWRIGHT_ADMIN_DOC_ENABLED=enabled` (chart: `admin.doc.enabled`). Scope: `platform.read`
or higher. When the flag is off the route is absent (404).

```bash
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_TOOLS_API_KEY" "$SHIPWRIGHT_API_URL/doc" | jq .
```

The full admin API schema is also committed at `admin/openapi.json`.

---

## Lookups with a platform key

A `platform.read` (or `platform.ops`) key can call the read-only lookup and account-read routes; a full admin key is not needed. These are not admin-only: `POST /principals/lookup` and `POST /account-lookup/by-repos` (POST only to carry a list in the body), plus `GET /principals/by-email`, `GET /accounts` and `GET /accounts/{id}`. Every other mutating route is still 403 for `platform.read`, and creating or updating accounts stays admin-only.

---

## Safety Rules

- **Confirm before any DELETE** — cron deletions are not easily reversed.
- **Never attempt to delete system crons** — the API returns 403. Use `PATCH {"enabled": false}` to disable them instead.
- **Content PATCH requires `schedule` + `prompt` together** — you must resend both even when changing only one. For toggling only enabled, use `{"enabled": bool}` with no schedule/prompt.
- **preCheck must be `plugin:script`** — any other form returns 403.
- **If the API isn't responding**, stop and tell the user — don't guess or retry blindly.
- **If a call returns 403 for an env, tool, plugin, marketplace, token, repo or lifecycle change**, that is the tools-token policy, not a bug. Make the change in the admin UI.
