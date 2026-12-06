# Plan: glossary-ownership

## Pass 1 — 2026-12-06 — no registered spec (planned from a discussion)

### Problem
The admin console glossary page has two halves. The shipwright half is owned by shipwright and kept in sync with its own help catalogue. The platform half (36 sections under a `## Platform` heading, about 230 lines) documents terms whose anchors are defined in the agent repo's help catalogue, yet the prose and headings live only in shipwright's `admin-console-glossary.mdx`. Two sources of truth: renaming or adding an anchor in the agent needs a hand edit in shipwright, and a bump fails CI until someone does it (shipwright#5983).

### Principle
Documentation lives next to the implementation it describes, in the agent repo's `docs/`. The bump vendors those docs into shipwright's read-only `docs/platform/`, and the site renders from the snapshot. The agent never needs to know about the site.

### Findings
- Docs flow today: agent `docs/*.md` -> bump vendors them to `docs/platform/` (read-only, guarded) -> site pages in `site/src/content/docs/*.mdx` are hand-written; `site/docs-source-map.json` is an audit artifact mapping each page to its sources.
- Experiment on a throwaway branch with a dummy vendored file: an MDX import of a markdown file under `docs/platform/` renders its `<h4 id>` markup in both `astro build` and `astro dev`; the vendored file's HTML header comments are harmless.
- The page carries 6 platform sections with no catalogue entry (`badge-custom`, `badge-disabled`, `badge-from-image`, `badge-not-on-installation`, `badge-template`, `marketplaces`), so the coverage check is one-directional: every catalogue anchor needs a section, extras are allowed.
- The agent repo already tests its docs with `docs/*.content.test.ts` files; the new test follows that pattern.
- The site installs with bun, not npm.

### Design
1. Agent: add `docs/admin-console-glossary.md` holding the platform half verbatim (group headings and `<h4 id>` terms, wording and anchors unchanged) and `docs/admin-console-glossary.content.test.ts` asserting every `HELP_CATALOGUE` anchor has a section.
2. Shipwright, in the paired bump task: bump the pin (the bump vendors the new file), replace the `## Platform` body of `admin-console-glossary.mdx` with an import of `docs/platform/admin-console-glossary.md`, delete the cross-repo platform-anchor existence check and its test (the agent's test now guarantees it), and add the vendored file to `site/docs-source-map.json`.
3. The shipwright half and its word-for-word catalogue sync test are untouched.

### Tasks

| Task | Title | Repo | Depends on | Complexity | Model |
|------|-------|------|------------|-----------|-------|
| 1.1 | docs: add the platform admin console glossary with an anchor coverage test | app-vitals/agent | — | 2 | haiku |
| 2.1 | chore: bump agent packages and render the platform glossary from the vendored snapshot | app-vitals/shipwright | 1.1@released | 3 | sonnet |

### Dependency Map

```
1.1 (agent) ──@released──> 2.1 (shipwright, chore/platform-release)
```

### Breaking Change Safety
1.1 adds a docs file and a test; it touches no contract path, so the gate needs no pairing. 2.1 is the planned follow-up: the vendored file arrives with the next bump, so the bump is owned by 2.1 instead of landing unplanned. Safe to deploy standalone: yes for 1.1; 2.1 only after 1.1 is released.

### Decision Log
- Docs in the agent repo and vendored, over an exported glossary function: it reuses the existing docs flow and adds no package API.
- The check lives in the agent repo's CI, so the catalogue and its prose change in one PR.
- Specialists needs no task: it does not consume the glossary.
- `@released` gate kept: tasks in app-vitals/agent reach `released`.
