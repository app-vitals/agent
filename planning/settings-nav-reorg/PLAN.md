# Plan: settings-nav-reorg

## Pass 1 — 2026-12-04

Rework two items in the admin settings left nav. The nav is built entirely in this
repo (`buildSettingsNav` in `admin/src/admin-ui-settings-layout.ts`); consumers only
contribute extra items through `SettingsNavContribution`, so no consumer change is needed.

### Design

- **Preferences → Personal.** Today it sits in the "Account" section. Move it to
  a new "Personal" section. Visible to every role. Verified: the Shipwright consumer already
  contributes Notifications to `section: "Personal"` (`repos/shipwright/admin/src/coding/coding-settings-nav.ts:22`),
  so Preferences joins it. This repo's smoke tests (`admin-ui-settings.smoke.test.ts:95,265`) and unit
  tests (`admin-ui-settings-layout.unit.test.ts:177,203`) still use `section: "Account"` as fixtures; they
  keep passing (a contribution into "Account" just lands beside the Account items) but should be
  switched to "Personal" to match the real consumer.
- **Section order: Account, Personal, Platform.** "Personal" goes after "Account" (and before
  "Platform"). Landing item via `firstVisibleSettingsItem`: owner and admin with an account land on
  Account; a member lands on Preferences; an admin with no account (Account item stripped by
  `withoutAccountItem`) now lands on Accounts, where it used to land on Preferences. Accepted
  behavior change, since Accounts is that admin's primary page.
- **Accounts → Account.** Today the admin-only "Accounts" list sits under "Platform".
  Move it into the "Account" section beside the owner-only "Account" item.
  Visibility by role: owner sees Account; admin sees Account and Accounts; member sees neither.
- **Members see no Account section.** The Account page already 404s for plain members, so the
  nav must not render it. `filterSettingsNavForRole` already drops empty sections. With Preferences
  gone from "Account", the section holds only Account (owner) and Accounts (admin), so for a member
  it is empty and dropped. This holds regardless of consumer section names, because consumer
  contributions to "Account" would only be a problem if a consumer still used that section, and
  the Shipwright consumer uses "Personal" (see above).
- Role-dependent label/path is not expressible in one nav item, so two items with separate visibility flags are used.
- Consumer pin bump is not planned: the release rollout bumps `@app-vitals/agent-admin` automatically and consumer nav contributions are unchanged.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| settings-nav-reorg-1.1 — feat: move Preferences to Personal and Accounts to Account in settings nav | — | |

Task 1.1 includes tests and docs:
- `admin/src/admin-ui-settings-layout.unit.test.ts`: section order, role visibility (member sees no Account heading), landing item per role.
- `admin/e2e/settings-nav.e2e.ts:198-209`: group assertion `["Account", "Platform"]` becomes `["Account", "Personal", "Platform"]`; update the item-move steps.
- Smoke tests (`admin-ui-settings.smoke.test.ts`, `admin-ui-settings-nav-context.smoke.test.ts`): switch Notifications fixtures to "Personal"; fix any nav assertions that break.
- `docs/admin-service.md:187`: "Accounts ... under Platform" becomes "under Account"; document the Personal section and the landing rule.

Safe to deploy standalone: yes (item moves only; paths unchanged).
