# Plan: breaking-change-gate-help-summary

## Problem
The breaking-change gate flags summary-only edits to `HELP_CATALOGUE`
(`admin/src/admin-ui-help-catalogue.ts`) as breaking. The const is declared
`as const satisfies Record<string, HelpEntry>`, so the emitted `.d.ts` embeds every
`summary` string as a literal type, and `@clerk/break-check` reports a breaking change
when one changes. Reproduced locally: tsc emit OK, break-check "Breaking changes: 1".
It blocks tooltip rewording PRs (e.g. #575) on a paired-downstream-task requirement that
cannot apply.

## Design
Add a small `defineHelp()` helper in the catalogue module and wrap the literal in it:

- Generic `const T extends Record<string, HelpEntry>`, returning
  `{ [K in keyof T]: { summary: string; anchor: T[K]["anchor"] } }`.
- The emitted declaration keeps ids and anchors as literal types and widens `summary`
  to `string`, so rewording is invisible to break-check.
- Removing or renaming an id or an anchor stays breaking (type change). Adding an anchor
  is still caught by the existing anchor-pairing check (`parseHelpAnchors`).
- `HelpId`, `getHelpEntry`, `renderHelpTip`, `helpDocsHref` signatures unchanged.

Rejected: loosening the classifier to ignore literal-value changes (weakens a gate over
the whole published surface); widening to `Record<string, HelpEntry>` (stops id/anchor
removals being caught).

Risk: `parseHelpAnchors` locates `export const HELP_CATALOGUE` and scans the object
literal; the literal now sits inside a call, so verify it still parses and fails closed.

## Tasks
| Task | Depends on | HITL |
|---|---|---|
| breaking-change-gate-help-summary-1.1 | — | |

Safe to deploy standalone: yes (type-level only, no runtime change).

## Dependency Map
[START]
  └─ breaking-change-gate-help-summary-1.1 (no deps)

PR #575 (task security-audit-phase5-supply-chain-docs-3.2) needs no edge: once 1.1 is
on main, rebase/re-run its CI and unblock it.
