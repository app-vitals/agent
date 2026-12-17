# Plan: emu-login-allowlist

Accept GitHub Enterprise Managed User logins (`<handle>_<shortcode>`) in the
author allowlists. Home repo: `app-vitals/agent`.

## Pass 1

### Design

- **Problem:** `isGithubLogin()` (`lib/github-login.ts`) allows only
  alphanumerics and single hyphens (plus `app/<slug>`). Managed User logins
  carry a `_<shortcode>` suffix, so the admin create/update forms and the
  agents API reject them with "Author allowlist entries must be valid GitHub
  logins."
- **Change:** accept one optional `_<alphanumeric shortcode>` suffix on a
  regular login, e.g. `^[a-zA-Z0-9]+(-[a-zA-Z0-9]+)*(_[a-zA-Z0-9]+)?$`. The
  `app/<slug>` form is unchanged (no underscore). Length cap stays 39 on the
  whole login. Purely additive: nothing previously valid becomes invalid.
- **Test change (task 1.1):** `lib/github-login.unit.test.ts` currently has
  "returns false for a login containing an underscore" (`octo_cat`), which the
  new regex contradicts. Task 1.1 replaces it with accepted cases (`octo_cat`,
  `my-org_abc1`) and rejected cases (`octo__cat`, `_octo`, `octo_`,
  `app/foo_bar`, a 40-char login with suffix).
- **Call sites** (all route through `isGithubLogin`, no edits needed):
  `admin/src/admin-ui.ts` (add-login forms), `admin/src/agents.ts`,
  `admin/src/openapi-schemas.ts`.
- **Matching (verified, no change):** review gate is
  `authorAllowlistRef.get().includes(login)` in shipwright
  `agent/src/coding/check-review.ts` (exact, case-sensitive; GitHub returns
  the login with its suffix). Patch queries `gh pr list --author <login>`.
  Neither strips or rejects underscores.
- **Pin bump:** the release conductor dispatches `bump-agent.yml` in
  app-vitals/shipwright, which re-pins `@app-vitals/agent-*` and refreshes the
  `docs/platform` snapshot. No consumer task is needed.
- **Docs:** update `docs/shared-lib.md` (the shipwright `docs/platform/`
  copy is a generated snapshot; never edited by hand).

### Assumptions

- The 39-char cap applies to the whole login including the suffix. The login
  that prompted this is 15 characters.
- Case-sensitive exact matching is existing behaviour and out of scope.

### Tasks

| Task | Depends on | Layer | Model |
|---|---|---|---|
| emu-login-allowlist-1.1 | — | Shared | haiku |

Safe to deploy standalone: yes (loosens validation only).

### Decision Log

- Consumer pin-bump task: defaulted to none, because `bump-agent.yml` does it on release.
