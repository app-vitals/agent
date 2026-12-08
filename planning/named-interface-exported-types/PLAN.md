# Plan: named-interface-exported-types

Session `named-interface-exported-types`, home repo `app-vitals/agent`. Spec 1 (`PRODUCT-SPEC.md`).

## Pass 1 — 2026-12-08 — specs 1

### Design

Exported `Pick` / `Omit` aliases hide their member list inside the alias text, which the exported-TS classifier compares as one string. Converting them to named interfaces with explicit members makes later additive changes diff cleanly. A Biome rule then keeps new ones out.

**1. Migration (task 1.1).** Convert every exported alias or `extends` clause with a string-literal key list. Members are written as indexed access types (`Service["method"]`) so each stays tied to its source type; optionality is kept as it is today. About ten conversions in `admin/src` (nine aliases plus one `interface … extends Omit<…>`). Three aliases are exempt because they wrap generated or third-party types: the Prisma transaction client alias, the audit retention Prisma alias and the Slack web client alias. The interfaces are structurally identical, so no runtime change. `tsc` is the equivalence check.

**2. Downstream pairing (tasks 1.2, 1.3).** The classifier sees alias to interface as "removed type alias", so 1.1 is breaking once and needs one paired task per downstream consumer returned by the release conductor lookup (dependency bump and adaptation in one PR, on the branch the lookup names).

**3. Lint rule (task 2.1).** A Grit rule in `biome-plugins/` flags an exported type alias, or an exported interface `extends`, whose type arguments contain a string-literal type under `Pick` / `Omit` (also inside `Partial` / `Required` or an intersection). `Partial<NamedType>`, indexed access types and non-exported types are not flagged. A prototype run flagged the intended cases and ignored the others. Registered next to the existing named-option-types plugin (same file set, error severity). The three exempt aliases carry a `biome-ignore` with a one-line reason. The convention is added to CLAUDE.md and CONTRIBUTING.md.

**Test strategy.** No runtime behaviour changes. Task 2.1 adds a unit test for the new Grit rule, modelled on `biome-plugins/named-option-types.unit.test.ts` (writes fixtures to a temp dir and runs `biome lint`), covering flagged cases (`Pick` / `Omit` with string-literal keys, including inside `Partial` / `Required` or an intersection, and on an interface `extends`) and not-flagged cases (`Partial<NamedType>`, indexed access types, non-exported types). The repo-wide `bun run lint` over converted code and typecheck cover the migration.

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

## Pass 2 — 2026-12-08 — specs none (literal-typed exported consts)

### Design

The same false positive as the selection types exists for exported consts initialised with a literal, an array, an object or an `as const` expression: the declared type is the literal itself, so adding a tuple member, or changing a numeric limit, reads as a type change to the exported-TS classifier. About 170 such untyped exports exist in `lib`, `runtime` and `admin/src` (about 100 are `as const`); only a handful have a type derived from them.

**Pattern.** An exported const's declared type is its contract. Const data (allowlists, limits, lookup tables) is annotated with a wide type (`readonly string[]`, `number`, `Record<string, T>`, or a named interface for an object) so editing its values is not a type change. A literal type is kept only when something derives a type from it (`typeof X[number]`, `keyof typeof X`) and that union is meant to be the contract; such a const carries a one-line `biome-ignore` stating that.

**Test for "relied on".** Widening is correct unless it fails typecheck somewhere; a const whose widening breaks a caller or a derived type is by definition relied on, so it keeps its literal type and gets the `biome-ignore`.

**Tasks.** 3.1 converts the exported literal consts in one PR (breaking once, so one pairing: 3.2 and 3.3). 4.1 adds a second Grit rule, after 3.1, flagging an exported const with no type annotation whose initializer is a literal, array, object, or `as const` / `satisfies` expression of those. Calls such as schema builders are not flagged. Kept as a separate milestone from pass 1 so each PR stays reviewable and the first pairing round is not blocked on the larger conversion.

**Order.** 3.1 has no dependency on pass 1 and may run in parallel, but both touch contract paths so their PRs serialize at the gate. 4.1 depends on 2.1 (the plugin registration in `biome.json`) and on 3.1 (the conversions and the `biome-ignore` markers must exist before the rule is enabled).

**Test strategy.** No runtime change. Typecheck is the equivalence check for 3.1; the repo-wide lint run plus the unit test is the check for 4.1. Task 4.1 adds a unit test for its Grit rule following the same `named-option-types.unit.test.ts` pattern, covering flagged cases (unannotated exported const initialized with a literal, array, object, or `as const` / `satisfies` expression of those) and not-flagged cases (annotated consts, schema-builder calls, non-exported consts).

### Tasks

| Task | Repo | Title | Depends on |
|---|---|---|---|
| named-interface-exported-types-3.1 | home | refactor: annotate exported const data with wide types | — |
| named-interface-exported-types-3.2 | downstream consumer | chore: adopt agent release with wide-typed exported consts | 3.1@released |
| named-interface-exported-types-3.3 | downstream consumer | chore: adopt agent release with wide-typed exported consts | 3.1@released |
| named-interface-exported-types-4.1 | home | chore: forbid unannotated literal exported consts | 2.1, 3.1 |

```
[START]
  └─ 3.1: annotate exported const data
        ├─ 3.2, 3.3: downstream consumer bumps (3.1@released)
        └─ 4.1: lint rule (needs 2.1, 3.1)
```

HITL: none.

### Breaking Change Safety

3.1 changes the declared type of each converted const (literal to wide), which the classifier counts as a type change, once; paired by 3.2 and 3.3. No consumer code is expected to change. Safe to deploy standalone: yes at runtime; the gate requires the pairing. 4.1 adds a lint rule and comments only: safe standalone.

### Follow-on (not a task)

Other tasks that edit a literal-typed const (for example an allowlist that grows) are held until 3.1 merges; after that, appending to a `readonly string[]` is not a type change and passes the gate. Those PRs will conflict on the converted line and a patch cycle resolves it.

### Decision Log

- Separate milestone and pairing (owner's choice) rather than folding into 1.1: the conversion is about 165 sites, a different review from the alias work.
- Keep the literal type only where something derives a type from it, decided by typecheck failing on widening, not by a hand-kept list.
- Edges use `3.1@released`: the gate requires that form, and `@released` is reached in both downstream repos.
