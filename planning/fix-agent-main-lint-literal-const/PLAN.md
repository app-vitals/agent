# fix-agent-main-lint-literal-const

## Pass 1 — 2026-12-09 — no spec (cause found while unblocking agent#617, #618, #646)

### Design

Main CI went red at 5df941a (#651), which added a lint rule forbidding an exported const with no
type annotation whose initializer is a literal. `TEMPLATE_PROVISIONING_SETTING_KEYS` in
`admin/src/agent-template-items.ts:57` (added by #576, merged an hour earlier) is flagged. The two
PRs raced; neither saw the other.

The rule allows keeping a literal type when another type derives from it, with a `biome-ignore`
giving the reason. `TemplateProvisioningSettingKey` derives from this const via `typeof`, so the fix
is a `biome-ignore lint/plugin` line above it, the same form as `github-enterprise-apps.ts` and
`agent-mcp-servers.ts`. Widening the type was rejected: it would break the derived key type.

### Tasks

| Task | Repo | Depends on |
|---|---|---|
| fix-agent-main-lint-literal-const-1.1 | app-vitals/agent | none |

Safe to deploy standalone: yes (comment-only; no contract path is touched, so no downstream tasks).

### Decision Log

- Widen the type vs keep literal with a biome-ignore: defaulted to the ignore, because a derived key type depends on the literal.
