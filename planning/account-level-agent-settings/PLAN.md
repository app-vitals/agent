# Plan: account-level-agent-settings

Home repo: `app-vitals/agent` · Also targets: `app-vitals/shipwright` · Spec: `PRODUCT-SPEC.md` (spec 1)

## Pass 1 — 2026-12-09 — specs 1

### Design

**Approach.** Add a `phaseMethodology` item kind to account templates. The agent repo owns templates, validation of the item envelope, the reconcile and the editor; Shipwright's coding extension owns the `AgentPhaseMethodology` rows, the phase/value validation rules and the agent-page card. The two sides meet at the existing optional extension port `AgentPhaseMethodologyServiceLike`, which today only has `list(agentId)`.

**Port (agent repo, additive).** New optional methods on `AgentPhaseMethodologyServiceLike`: `validate(phase, value)` (called when a template is saved, so an unknown phase or invalid value is a 422 with the extension's own message), `applyTemplate(agentId, desired)` (apply the merged phase -> value map; returns counts and conflicts), and `resetTemplate(agentId, desired)`. An extension that omits them keeps compiling; the kind is then accepted in templates but applying it is reported as a no-op.

**Reconcile (agent repo).** The merged template's `phaseMethodology` items become a `phase -> subagentType` map. The reconcile runs in one database transaction over the agent's own tables, but the methodology rows live behind the extension's own client, so `applyTemplate` is called once per agent **after the transaction commits**. This deviates from the spec's "same transaction" wording and is recorded in the Decision Log. A failure there is reported in the reconcile result and retried on the next reconcile, which is idempotent. Detached agents and unknown specialties are skipped as for other kinds; `counts.phaseMethodology` (`created`, `updated`, `adopted`, `deleted`) is added to the result.

**Rows (shipwright).** `AgentPhaseMethodology` gains `rowSource` (`template` | `custom`, default `custom`) and `enabled` (default true; false is a tombstone) in an additive migration, so existing rows read as `custom`, enabled. `applyTemplate` follows the marketplace rules: create missing as `template`; update a `template` row in place; adopt an enabled `custom` row with the same value; report a conflict for a `custom` row with a different value; delete `template` rows the template no longer defines; never delete `custom` rows; never re-add or re-enable a tombstone. `PUT /agents/:id/phase-methodology` stamps `custom`/enabled; `DELETE` tombstones a `template` row and deletes a `custom` row. `GET /agents/:id/config` returns only enabled rows; the list route exposes `rowSource` and `enabled`.

**UI.** Template editor form (phase select, reviewer-list field) in the agent repo; `template`/`custom` badges and a disabled state on the agent page's methodology card in Shipwright.

**Layers/tests.** Per the spec's Testing Strategy: integration for reconcile, service and config route (real database; port double on the agent side); unit for validators and the Helm-seed rejection; smoke for editor and card.

### Breaking Change Safety

- Every agent-repo change is additive (a new item kind, optional port methods, an optional result field). The new kind is rejected by older extensions only as a reported no-op. Contract paths are touched (`admin/src`), the classifier should read the change as non-breaking; downstream consumers still get paired bump tasks (below) as the repo's contract config requires.
- Shipwright columns are added with defaults (`rowSource` default `custom`, `enabled` default true): existing rows satisfy them with no backfill, so no constraint-before-backfill gap.
- The `rowSource`/`enabled` migration (2.1) ships before the service and config-route changes that read them (2.3): safe in either order of deployment because the columns have defaults and nothing reads them until 2.3.
- Adoption of the new agent release by consumers is gated with `@released` edges (agent-repo tasks in this repo reach `releasedAt`, verified in the task store).

Safe to deploy standalone: yes for every task, given the ordering above.

### Tasks

| Task | Repo | Title | Depends on | Cx | Model |
|---|---|---|---|---|---|
| account-level-agent-settings-1.1 | agent | feat: add phaseMethodology template item kind and optional extension port | — | 4 | sonnet |
| account-level-agent-settings-1.2 | agent | feat: apply phaseMethodology template items in the reconcile | 1.1 | 4 | sonnet |
| account-level-agent-settings-1.3 | agent | feat: add phaseMethodology form to the template editor | 1.1 | 3 | sonnet |
| account-level-agent-settings-1.4 | agent | docs: document the phaseMethodology template kind | 1.2, 1.3 | 1 | haiku |
| account-level-agent-settings-2.1 | shipwright | feat: add rowSource and enabled to phase methodology rows | — | 3 | sonnet |
| account-level-agent-settings-2.2 | shipwright | chore: adopt the agent release with the phase methodology template port | 1.1@released, 1.2@released | 1 | haiku |
| account-level-agent-settings-2.3 | shipwright | feat: implement the template apply and validate port for phase methodology | 2.1, 2.2 | 4 | sonnet |
| account-level-agent-settings-2.4 | shipwright | feat: show template and custom badges on the methodology card | 2.3 | 2 | haiku |
| account-level-agent-settings-2.5 | shipwright | docs: document template-sourced phase methodology rows | 2.3, 2.4 | 1 | haiku |
| account-level-agent-settings-3.1 | second downstream consumer | chore: adopt the agent release | 1.2@released | 1 | haiku |

### Dependency Map

```
[START]
  ├─ 1.1 template kind + port (agent)
  │     ├─ 1.2 reconcile ──────────────┬─ 1.4 docs (needs 1.2, 1.3)
  │     │      ├─ 2.2@released ─ 2.3 ─ 2.4 ─ 2.5 (2.3 also needs 2.1)
  │     │      └─ 3.1@released (downstream consumer bump)
  │     └─ 1.3 editor ────────────────┘
  └─ 2.1 rowSource/enabled migration (shipwright, no deps)
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| 1.1 | — | 1.2, 1.3, 2.2 | |
| 1.2 | 1.1 | 1.4, 2.2, 3.1 | |
| 1.3 | 1.1 | 1.4 | |
| 1.4 | 1.2, 1.3 | — | |
| 2.1 | — | 2.3 | |
| 2.2 | 1.1@released, 1.2@released | 2.3 | |
| 2.3 | 2.1, 2.2 | 2.4, 2.5 | |
| 2.4 | 2.3 | 2.5 | |
| 2.5 | 2.3, 2.4 | — | |
| 3.1 | 1.2@released | — | |

HITL scan: no tasks require human steps.

Not carried: "The Helm seed unit tests still reject a phaseMethodology key" is covered inside 1.1's acceptance criteria rather than as a separate task. "The repo's CI gate passes" is enforced by the merge gate.

### Decision Log

- Reconcile applies the phase values through the extension port once per agent after the agent's own transaction commits: chosen (confirmed in chat) over a shared transaction or duplicated validation. Consequence: not atomic with plugin/marketplace steps; failures are reported in the result and retried idempotently. This deviates from the spec's "same transaction" wording.
- Validation of phase and value lives in the extension (`validate` port method), not copied into the agent repo, so rules cannot drift.
- Dependency edges to the agent release use `@released`; the task store shows tasks in the agent repo reaching a released state.
- The two downstream bump tasks (2.2 and 3.1) run on the bump branches returned by the contract lookup, not invented ones.
- Priority `medium` on every task.
