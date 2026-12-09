# Plan: breaking-change-gate-observability

Make the breaking-change gate (`scripts/check-breaking-change*.ts`, CI `gates` job) explain itself:
why it failed, what exactly is breaking, and where the time goes.

## Why

Triage of a blocked task (PR #662, `credential-hiding-10.4`) showed the gate printing
"could not classify the exported TypeScript surface … failing closed" with no cause, and a gate step
that takes 0-36s on most PRs but 175-717s on about a fifth of them, with no way to see which phase
is slow. Findings in the code:

- `realExportsDeps()` (`scripts/check-breaking-change-exports.ts`) runs `tsc`, `prisma generate` and
  `npx break-check` with `stdio: "ignore"`: the failure text is discarded.
- No `spawnSync` call has a timeout, so a stuck child blocks the gate until the job limit.
- `classifyExportsTs()` and the OpenAPI/migration paths in `check-breaking-change.ts` catch errors and
  return `"failed"` with no detail.
- The gate prints a verdict only when clean; a breaking verdict names no symbols.
- A stale gitignored `admin/prisma/client` makes the head `tsc` emit fail, reported as `"failed"`.

## Design

Three layers, no behaviour change to what passes or fails:

1. **Diagnostics (task 1.1).** Child processes run with captured stdout/stderr (bounded) and a timeout.
   Each phase (checkout, prisma generate, emit base, emit head, snapshot, detect, oasdiff, squawk,
   downstream lookup) records elapsed seconds. On `"failed"` the gate prints the failing phase, exit
   status/signal, timeout flag and the tail of the captured output; `catch` blocks print the error message.
   Output stays free of repo names (counts only) per CONTRIBUTING.
2. **Per-break detail (task 1.2).** One verdict line per surface (exports, OpenAPI, migrations, help
   anchors): `clean | breaking | failed`. For a breaking TS verdict, print subpath, symbol and description
   from break-check's `report.json`; list unclassified files that force pairing. Mirror to
   `$GITHUB_STEP_SUMMARY` and upload `report.json` (and the diagnostics log) as a CI artifact.
   Consumer repo names are NOT printed (counts only rule).
3. **Local repro (task 1.3).** `scripts/check-breaking-change-local.ts <pr-number|base..head>` runs the
   exports classifier with the diagnostics output, generates the matching Prisma clients first, keeps the
   scratch dir, and prints verdict + report. Documents expected runtime, `BREAK_CHECK_ALL`, and the
   `oasdiff` requirement (skips the OpenAPI surface with a clear message when the binary is absent).

Explicitly out of scope: changing classification rules, patching the gate for new entrypoints, and any
decision on PR #662 itself.

## Tasks

| Task | Title | Depends on | Layer | Model |
|---|---|---|---|---|
| breaking-change-gate-observability-1.1 | feat: capture child output, phase timing and timeouts in the breaking-change gate | — | CLI | sonnet |
| breaking-change-gate-observability-1.2 | feat: report per-surface verdicts and breaking symbols from the gate | 1.1 | CLI | sonnet |
| breaking-change-gate-observability-1.3 | feat: add a local wrapper to reproduce the breaking-change gate | 1.1 | CLI | haiku |

```
[START]
  └─ 1.1 diagnostics
        ├─ 1.2 per-break detail + summary/artifact
        └─ 1.3 local repro wrapper + docs
```

Safe to deploy standalone: yes for all three (additive output, no interface removed or renamed;
`scripts/` is not a contract path in `.shipwright/contract.json`).

Not carried: none (no spec file; scope taken from the triage thread).

## Decision Log

- Consumer repo names in remediation text: dropped; CONTRIBUTING requires counts-only output.
- Spec: none registered; the plan is the source of truth for this session.
