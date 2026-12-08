# Named interfaces for exported selection types

## Problem
The breaking-change gate's exported-TypeScript classifier (break-check over API Extractor) compares an exported type alias as one opaque string. An alias such as `Pick<Service, "a" | "b">` carries its member list inside the alias text, so adding an optional key to that list reads as "type changed" and trips the gate, even though the change is purely additive. The same change written as a named interface is diffed member by member and passes.

## Goal
1. Convert the exported `Pick` / `Omit` selection types to named interfaces, so adding an optional member no longer trips the gate.
2. Add a Biome lint rule that prevents new exported `Pick` / `Omit` key lists, so the false positive does not return.

## Scope
- In: exported type aliases and interface `extends` clauses whose type arguments contain a string-literal key list (`Pick<X, "a">`, `Omit<X, "a">`), including when wrapped in `Partial` / `Required` or intersected.
- Out: `Partial<NamedType>` and `Required<NamedType>` over a named type (the named type's own members are diffed under its name); non-exported types; test sources.
- Exempt (documented `biome-ignore`): aliases over generated or third-party types that cannot practically be written out member by member.

## Constraints
- Converting an alias to an interface is itself seen by the classifier as removing the alias, so the migration is breaking exactly once and needs the downstream pairing.
- The existing named-option-types Biome plugin is tested by `biome-plugins/named-option-types.unit.test.ts`; follow that test's pattern for the new rules.

## Success criteria
- No exported `Pick` / `Omit` key list remains outside the exempt list.
- `bun run lint` fails on a new exported `Pick` / `Omit` key list and passes on `Partial<NamedType>`.
- Adding an optional member to a converted interface passes the exported-TS classifier with no pairing.
