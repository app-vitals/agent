# breaking-change-nested-inline-types

## Pass 1 — 2026-12-06 — no spec file (described in chat)

### Background

PR #548 added an optional member to `RenderAgentDetailPageOptions.template`, an
inline object type. The breaking-change gate's TypeScript classifier
(break-check) compares an inline object type as one unit, so the change was
reported as breaking even though it was purely additive, and the PR was
blocked pending downstream pairing. The fix there was to add a sibling
optional property instead.

`named-option-types.grit` already bans inline object types on exported
function parameters for this reason. It does not cover inline object types
on properties of exported interfaces and type aliases, so the same trap
remains one level down.

### Design

- Extend the Biome plugin to flag a property signature whose type is an
  inline object type, inside an exported interface or exported object type
  alias. Error severity, same scope as the existing rule (non-test sources;
  generated `lib/admin-types.ts` excluded).
- Fix every existing violation by naming the type (an exported interface,
  or a non-exported one where the property is not part of the exported
  surface). A measured probe found roughly 30 hand-written violations
  across `admin/src`, `lib` and `runtime`; the generated file accounts for
  67 more and is excluded.
- Rule and fixes ship in one PR: the rule is error severity, so lint would
  fail on `main` otherwise.
- Update the `CLAUDE.md` bullet on named option types to cover properties.

### Decision: why not a classifier downgrade

A classifier change that ignores additive-optional edits would work, but it
parses break-check's report text and relaxes the gate. The lint rule keeps
the gate strict and enforces the convention structurally. Considered and
declined for now; revisit only if inline types keep reappearing.

### Breaking Change Safety

Naming an inline type is structurally identical but break-check compares
type text. A probe (inline `{detached: boolean}` to a named interface with
the same members) was reported as breaking. The migration PR will therefore
trip the gate and needs the downstream pairing: one consumer task per
consumer repo returned by the lookup, each depending on
`breaking-change-nested-inline-types-1.1@released`. Behavior is unchanged,
so the consumer tasks are version bumps only. `@released` was verified
reachable (66 released tasks in the home repo).

Safe to deploy standalone: yes (no runtime or schema change), though the gate
requires the pairing.

### Tasks

| Task | Repo | Title | Depends on | HITL |
|------|------|-------|-----------|------|
| breaking-change-nested-inline-types-1.1 | app-vitals/agent | refactor: name inline object types on exported properties and lint them | — | |
| breaking-change-nested-inline-types-2.1 | app-vitals/specialists | chore: adopt agent release with named exported property types | 1.1@released | |
| breaking-change-nested-inline-types-2.2 | app-vitals/shipwright | chore: adopt agent release with named exported property types | 1.1@released | |

### Dependency Map

```
[START]
  └─ breaking-change-nested-inline-types-1.1 (no deps)
        ├─ breaking-change-nested-inline-types-2.1 (needs 1.1@released)
        └─ breaking-change-nested-inline-types-2.2 (needs 1.1@released)
```

Consumer repos and branches come from the downstream-consumers lookup.
