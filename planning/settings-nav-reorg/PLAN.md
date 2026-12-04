# Plan: settings-nav-reorg

## Pass 1 — 2026-12-04

Rework two items in the admin settings left nav. The nav is built entirely in this
repo (`buildSettingsNav` in `admin/src/admin-ui-settings-layout.ts`); consumers only
contribute extra items through `SettingsNavContribution`, so no consumer change is needed.

### Design

- **Preferences → Personal.** Today it sits in the "Account" section. Move it to
  "Personal", the section consumer extensions already join (e.g. Notifications). Visible to every role.
- **Accounts → Account.** Today the admin-only "Accounts" list sits under "Platform".
  Move it into the "Account" section beside the owner-only "Account" item.
  Visibility by role: owner sees Account; admin sees Account and Accounts; member sees neither.
- **Members see no Account section.** The Account page already 404s for plain members, so the
  nav must not render it. `filterSettingsNavForRole` already drops empty sections; Preferences
  leaving "Account" means members cannot end up with an empty heading.
- Role-dependent label/path is not expressible in one nav item, so two items with separate visibility flags are used.
- Consumer pin bump is not planned: the release rollout bumps `@app-vitals/agent-admin` automatically and consumer nav contributions are unchanged.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| settings-nav-reorg-1.1 — feat: move Preferences to Personal and Accounts to Account in settings nav | — | |

Safe to deploy standalone: yes (item moves only; paths unchanged).
