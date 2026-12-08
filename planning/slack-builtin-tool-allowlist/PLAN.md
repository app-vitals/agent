# Plan: slack-builtin-tool-allowlist

Home repo: app-vitals/agent. Spec: PRODUCT-SPEC.md.

## Pass 1

### Design
- Root cause: `runtime/mcp-proxy.ts` (connectBackend) keeps only tools in `new Set(config.allowedTools)`;
  an empty set exposes nothing. Docs call the proxy allowlist authoritative for every server type.
  The built-in Slack form (`admin/src/admin-ui-mcp-servers.ts`, `builtinSlackFields`) says
  "none checked = all tools", which contradicts that.
- `toBackendConfigs` (`runtime/mcp-proxy-admin-registry.ts`) skips a built-in Slack entry when the
  agent has no `SLACK_BOT_TOKEN`, with no log.
- Decision (approved): reject an empty allowlist for the built-in Slack entry (fail closed) rather
  than treating it as allow-all. stdio/http semantics are unchanged.
- Admin: `validateSlackToolAllowlist` rejects an empty list (422) on create; on update it validates the
  merged list, so an unrelated PATCH to an existing empty entry is not blocked unless tools are sent.
  Form pre-checks all tools on add; legend reworded. The card flags an existing empty entry as inert.
- Runtime: log a warning (entry name only) when a built-in Slack entry is dropped for a missing token
  or carries an empty allowlist.

### Tasks
| Task | Repo | Layer | Depends on | Model |
|---|---|---|---|---|
| slack-builtin-tool-allowlist-1.1 | app-vitals/agent | API | none | sonnet |
| slack-builtin-tool-allowlist-1.2 | app-vitals/agent | Background | none | haiku |

### Dependency Map
[START]
  ├─ slack-builtin-tool-allowlist-1.1 (no deps)
  └─ slack-builtin-tool-allowlist-1.2 (no deps)

### Breaking Change Safety
1.1 tightens validation on a create/update path: an empty allowlist previously saved (and was inert),
and now 422s. Existing empty rows are left untouched and flagged, not migrated. Safe to deploy standalone: yes.
1.2 adds log lines only. Safe to deploy standalone: yes.

### Not carried
- Card warning for a missing SLACK_BOT_TOKEN: admin cannot see the agent runtime env; the runtime log in 1.2 covers it.
- shipwright's copy of the proxy docs is not updated here.

### Decision Log
- Empty allowlist on built-in Slack: reject (fail closed) over allow-all, per approval.
