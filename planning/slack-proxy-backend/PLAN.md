# Plan: slack-proxy-backend

Requested by Dan McAulay (Slack). Goal: make the Slack bot work without handing the bot credential to `claude -p`, while keeping what the agent does today: post in other channels, mention people, read threads, react, upload.

## Pass 1 — specs: none (verbal description)

### Design

- **Path:** Claude calls Slack through the MCP proxy. Claude to proxy to a first-party Slack backend (a child of the proxy) to the Slack API. The runtime's own Slack client (Socket Mode, receiving messages, posting the final reply) stays direct and is unchanged. Those are separate paths with the same token.
- **Backend:** a bun script run through the existing stdio connector under the lockdown preload, with the bot token in its env. The token is non-dumpable and redacted from results. The runtime hands the token to the proxy at startup, so it is never stored in the admin registry and never duplicated.
- **Tools (decision: not scoped-say-only):** post_message, reply in thread, read_thread, read_channel, add_reaction, lookup_user (resolves a person to an `<@U…>` mention), list_channels, upload_file and open_dm. They map one to one onto the scopes in `AGENT_BOT_SCOPES`, so no new Slack scopes are needed. Search is out of scope (it needs a user token); `chat:write.public` is not granted, so posting works only in channels the bot is in.
- **Run context (decision):** tools take explicit `channel` and `thread_ts` arguments; Claude reads `SLACK_CHANNEL_ID` and `SLACK_THREAD_TS` from its env, which are not secret. No per-run signed context in v1; add it later only if some installs need hard thread-only agents.
- **Guardrails:** `<!channel>`, `<!here>`, `<!everyone>` and user-group mentions blocked by default; optional per-agent channel allow and deny lists; rate limit; an audit line per call; text length cap. The policy lives in a pure module and is enforced the same way whichever channel Claude names.
- **Config:** a built-in Slack entry on the admin MCP servers page (new `builtin` transport) holds the non-secret policy settings and the tool allowlist.
- **Migration:** `slack-say` and its skill move to the tool. Then `SLACK_BOT_TOKEN` moves from the child allow-list to runtime-only in `lib/child-env.ts`. Anything that still posts directly with the token breaks at that point, so the removal waits for the plugin move to be deployed and greps every plugin for remaining use.
- **Related:** the official Slack MCP (user tokens, OAuth, internal or directory apps only) can be added later as an OAuth connector through `mcp-proxy-oauth` when Claude needs to read or search Slack.

### Breaking Change Safety
Tasks 1.1-2.1 are additive. Task 2.2 removes a secret from the child env and is the only breaking step: it depends on `slack-proxy-backend-2.1@deployed`, and its acceptance criteria require a grep for remaining direct uses. Safe to deploy standalone: yes for 1.1-2.1; 2.2 only after 2.1 is deployed.

### Tasks

| ID | Title | Deps | Complexity / Model |
|----|-------|------|-----|
| slack-proxy-backend-1.1 | feat(runtime): Slack backend core with tools and policy | — | 4 / sonnet |
| slack-proxy-backend-1.2 | feat(admin): built-in Slack entry and policy settings | 1.1 | 4 / sonnet |
| slack-proxy-backend-1.3 | feat(runtime): register the Slack backend with the runtime's token | 1.1, 1.2 | 4 / sonnet |
| slack-proxy-backend-2.1 | feat(plugin): move slack-say to the proxy's post tool | 1.3 | 3 / sonnet |
| slack-proxy-backend-2.2 | chore: make SLACK_BOT_TOKEN runtime-only | 2.1@deployed | 2 / haiku |
| slack-proxy-backend-3.1 | docs: Slack tools and policy guide | 2.2 | 1 / haiku |

### Dependency Map

```
[START] 1.1 core ─┬─ 1.2 admin settings ─┐
                  └──────────────────────┴─ 1.3 wiring ─ 2.1 slack-say ─ 2.2 token runtime-only ─ 3.1 docs
```

HITL scan: no tasks require human steps.
