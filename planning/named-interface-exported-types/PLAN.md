# Plan: named-interface-exported-types

Session `named-interface-exported-types`, home repo `app-vitals/agent`. Spec 1 (`PRODUCT-SPEC.md`).

## Pass 1 — 2026-12-08 — specs 1

### Design

Exported `Pick` / `Omit` aliases hide their member list inside the alias text, which the exported-TS classifier compares as one string. Converting them to named interfaces with explicit members makes later additive changes diff cleanly. A Biome rule then keeps new ones out.

**1. Migration (task 1.1).** Convert every exported alias or `extends` clause with a string-literal key list. Members are written as indexed access types (`Service["method"]`) so each stays tied to its source type; optionality is kept as it is today. About ten conversions in `admin/src` (nine aliases plus one `interface … extends Omit<…>`). Three aliases are exempt because they wrap generated or third-party types: the Prisma transaction client alias, the audit retention Prisma alias and the Slack web client alias. The interfaces are structurally identical, so no runtime change. `tsc` is the equivalence check.

**2. Downstream pairing (tasks 1.2, 1.3).** The classifier sees alias to interface as "removed type alias", so 1.1 is breaking once and needs one paired task per downstream consumer returned by the release conductor lookup (dependency bump and adaptation in one PR, on the branch the lookup names).

**3. Lint rule (task 2.1).** A Grit rule in `biome-plugins/` flags an exported type alias, or an exported interface `extends`, whose type arguments contain a string-literal type under `Pick` / `Omit` (also inside `Partial` / `Required` or an intersection). `Partial<NamedType>`, indexed access types and non-exported types are not flagged. A prototype run flagged the intended cases and ignored the others. Registered next to the existing named-option-types plugin (same file set, error severity). The three exempt aliases carry a `biome-ignore` with a one-line reason. The convention is added to CLAUDE.md and CONTRIBUTING.md.

**Test strategy.** No runtime behaviour changes, so no new unit or integration tests. The existing plugin has no automated tests; the repo-wide `bun run lint` over converted code is the check for the rule, and typecheck for the migration. Accepted gap: the rule itself has no regression test.

### Tasks

| Task | Repo | Title | Depends on | Layer | Complexity / model | Hours |
|---|---|---|---|---|---|---|
| named-interface-exported-types-1.1 | home | refactor: convert exported Pick/Omit aliases to named interfaces | — | Shared | 4 / sonnet | 3 |
| named-interface-exported-types-1.2 | downstream consumer | chore: adopt agent release with named-interface exported types | 1.1@released | Shared | 2 / haiku | 1 |
| named-interface-exported-types-1.3 | downstream consumer | chore: adopt agent release with named-interface exported types | 1.1@released | Shared | 2 / haiku | 1 |
| named-interface-exported-types-2.1 | home | chore: forbid Pick/Omit key lists in exported types | 1.1 | Shared | 3 / sonnet | 2 |

### Dependency map

```
[START]
  └─ named-interface-exported-types-1.1: convert exported Pick/Omit aliases
        ├─ named-interface-exported-types-1.2: downstream consumer bump (needs 1.1 @released)
        ├─ named-interface-exported-types-1.3: downstream consumer bump (needs 1.1 @released)
        └─ named-interface-exported-types-2.1: lint rule (needs 1.1)
```

HITL: none.

### Breaking Change Safety

- 1.1 removes each converted alias and re-adds the same name as an interface with identical members: the classifier counts it as a removal. Atomic update: no consumer needs to change code (same name, same members), and the paired tasks 1.2 and 1.3 are the gate's pairing. Safe to deploy standalone: yes at runtime; the gate requires the pairing.
- 2.1 adds a lint rule and comments only: safe to deploy standalone: yes.

### Follow-on (not a task)

A separate blocked task in another session adds an optional member to one of the converted aliases (`TemplateReconcileDep`). After 1.1 merges it can be unblocked; its PR will conflict on that alias and the patch cycle resolves it by adding the optional member to the interface.

### Decision Log

- Rule scope: defaulted to flagging only `Pick` / `Omit` with a string-literal key list (and `Partial` / `Required` wrapping them) — `Partial<NamedType>` is stable because changes to the named type are diffed under its own name. Chosen by the owner over a blanket ban of all utility types (about 16 conversions, duplicates fields).
- Exemptions: the three aliases over generated or third-party types use `biome-ignore` with a reason — writing them out member by member is impractical.
- Downstream pairing edges are `{id}@released` edges: the breaking-change gate requires that exact form, and tasks in both downstream repos were confirmed to reach `@released` (a recent task in each has a non-null release timestamp).
- One batch migration PR, not one per alias, so the gate's one-time breaking verdict is paired once.
