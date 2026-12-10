# Plan: security-audit-phase9a-review-settings

Phase 9a of an external security audit: two small per-agent review settings. Home repo: `app-vitals/agent` (column, API, form, template); second target: `app-vitals/shipwright` (review candidate selection, retention sweep, docs). No chart or Helm changes.

## Approach

- `reviewOnRequest` (boolean, default true = today's behavior): when false, requesting the agent as a reviewer no longer bypasses the self-review exclusion or the author-allowlist exclusion.
- `reviewRetentionDays` (integer, default 30, 0 keeps files forever): a sweep deletes old review artifact files.
- Both are coding-owned agent columns that follow `allowSelfReview` end to end: column, API, config bundle, console form, then a ref the shipwright coding extension reads.

## Investigation findings

- **Where the settings flow.** Coding-owned columns (`autoPostReviews`, `allowSelfReview`, `minConfidence`, `maxFindings`) live on the agent row; `cleanupMergedWorktrees` and `cleanupAfterDays` are runtime-owned. The config bundle (`GET /agents/{id}/config`) carries them, the shipwright coding extension copies bundle fields into small refs (for example the self-review ref), and the candidate provider reads the ref through its deps. A new field needs: column and migration, service create/update/get types, OpenAPI schemas and generated types, the bundle builder (with a default when absent), the console form and its handler, the Phase 8 audit settings diff, the extension ref, and the consumer.
- **Template settings.** Phase 3 added a `setting` template item kind with an allowlist of agent fields; its payload is `{ value: boolean }` and a setting is applied once at agent creation. `reviewOnRequest` is boolean and joins the allowlist; `reviewRetentionDays` is an integer and cannot be a template setting without widening the payload, so it is not template-settable (documented).
- **Requested-reviewer bypass.** In `agent/src/coding/check-review.ts` the bypass is computed once per PR (`isRequestedReviewer`, matching the agent's own login in `reviewRequests`) and used at three places: the self-review exclusion, the author-allowlist exclusion, and the post-review re-request path. When the flag is off it is treated as false everywhere. Allowlisted authors and every other exclusion (draft, automated label, dedup, hitl, blocked, bundle gate) are unchanged.
- **Review files.** Written to `state/reviews/` as `PR_REVIEW_{pr}.md` and `pr_review_{pr}.json` by the review and lean review commands; nothing ever deletes them. Enumerated readers of old files: the staged-review walkthrough (reads both files for PRs flagged `staged` in the task store, possibly weeks after the review) and the review-posting guide (posts right after a review). Patch does not read them and no code path reads `state/reviews.json`. So the sweep must skip PRs that are still staged, and delete only by age otherwise.
- **Where the sweep lives.** The review files are coding-owned artifacts and the staged flag is in the task store, so the sweep belongs to the shipwright coding extension (on the existing reconciler tick), not the generic platform runtime, which has no notion of review files.
- **Contract.** The new columns, the OpenAPI document and the generated types are contract paths. Paired consumer bump tasks (one per downstream consumer, gated on `@released`) are emitted; `app-vitals/agent` tasks reach `released` (verified).
- **Phase 8 interaction.** The audit settings diff has an explicit field allowlist; both new fields are added so setting changes are audited with before and after values.

## Decisions

1. `reviewOnRequest` default true (unchanged behavior), template-settable, with console help text describing the bypass (guidance in the UI rather than enforcement).
2. `reviewRetentionDays` default 30, 0 keeps forever, new column rather than reusing `cleanupAfterDays` (which governs worktrees and defaults to 14).
3. The sweep skips files of staged PRs regardless of age and removes only files older than the period.
4. Not changed: transcript retention (a docs note shipped in Phase 5); token files; worktree size.

## Tasks

| Task | Repo | Title | Depends on |
|---|---|---|---|
| 1.1 | agent | feat: add the review request and retention agent settings | none |
| 1.2 | agent | feat: console controls and template setting for review settings | 1.1 |
| 2.1 | shipwright | chore: adopt the review settings release | 1.1@released |
| 2.2 | second consumer | chore: adopt the review settings release | 1.1@released |
| 2.3 | shipwright | feat: honor reviewOnRequest in review candidate selection | 2.1 |
| 2.4 | shipwright | feat: review file retention sweep | 2.1 |
| 3.1 | shipwright | docs: review settings | 1.2, 2.3, 2.4 |

```
[START]
  └─ 1.1 ─┬─ 1.2 ───────────────┐
          ├─ 2.1@released ─┬─ 2.3 ─┴─ 3.1
          │                └─ 2.4 ─┘
          └─ 2.2@released
```

Breaking change safety: additive only (new columns with defaults, new optional bundle fields; consumers default when the fields are absent, so a consumer deployed before the platform keeps today's behavior). Safe to deploy standalone: yes for each.

HITL scan: no task requires human steps.

Not carried: a per-account template default for the retention days (template settings are boolean only); changes to worktree reaping.
