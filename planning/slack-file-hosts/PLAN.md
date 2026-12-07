# Plan: slack-file-hosts

## Pass 1 — 2026-12-07 — specs 1

### Design
All changes are in `runtime/slack.ts` and `runtime/slack.integration.test.ts`.
- **Business logic:** add optional `url_private_download` to `SlackFile` (additive, per CLAUDE.md). `downloadFile` requests it when present, else `url_private`. The existing host allowlist, manual redirect walk and 3-hop cap are unchanged, so the token still only goes to `files.slack.com`.
- **Failure visibility:** `buildPromptWithFiles` currently swallows null returns and thrown errors. It now adds a line such as `[attachment not fetched: {sanitized name}]` to the prompt for each file that did not download, so the agent can tell the user. The name goes through the existing `safeFilename` helper.
- **APIs / DB / Views:** none.
- **Tests:** integration tests in the existing `downloadFile` host allowlist block and the file-prompt blocks. No unit-layer change.
- **Risk accepted:** the `url_private_download` behaviour for PDFs comes from community reports, not Slack docs or our own repro. Task 1.1 falls back to `url_private`, so nothing regresses if the reports are wrong; the follow-up notice (1.2) makes any remaining failure visible.

### Tasks
| Task | Depends on | Blocks | HITL |
|------|-----------|--------|------|
| slack-file-hosts-1.1 | — | 1.2 | |
| slack-file-hosts-1.2 | 1.1 | — | |

```
[START]
  └─ slack-file-hosts-1.1: use url_private_download for Slack downloads
        └─ slack-file-hosts-1.2: tell the agent when an attachment is not fetched
```

Both tasks touch the same functions, so 1.2 depends on 1.1 to avoid conflicts.

Breaking Change Safety: both tasks are additions (optional field, extra prompt line). Safe to deploy standalone: yes.

### Decision Log
- Host allowlist: kept exact-match `files.slack.com`; `slack-files.com` not added — Slack's guide does not list it and the observed hop is a redirect.
