# Plan: breaking-change-base-prisma-client

## Pass 1 — 2026-12-08 — no spec file (description-driven)

### Problem
`check:breaking-change` (TS-surface classifier, `scripts/check-breaking-change-exports.ts`) emits declarations for the merge base and the PR head. `realExportsDeps.linkIntoCheckout` symlinks the working tree's generated Prisma clients (`admin/prisma/client`, `chat/prisma/client`) into BOTH checkouts. When a PR changes the Prisma schema (e.g. nullable -> required `accountId`, PR #617 / account-consistency-6.3), base source type-checks against the head client and fails with TS2322 (`account-move.ts`), so `emit` exits non-zero and the gate fails closed before comparing anything.

### Design
- Make `linkIntoCheckout` side-aware (pass the side label / rev).
- Head side: unchanged (symlink the working-tree clients).
- Base side: run `prisma generate --schema=admin/prisma/schema` (and chat's schema) inside the base checkout, outputting to `<base-src>/{admin,chat}/prisma/client`, instead of symlinking.
- Generation failure throws -> gate still fails closed. No silent fallback to the head client.

### Verification spike (2026-12-08)
Against #617's real merge base (f52b28f) and head: base source vs head client -> TS2322 x3 in `account-move.ts` (reproduces the crash); base source vs base-generated client -> `tsc` exit 0. `prisma generate` takes ~0.4s offline with existing node_modules. Not spiked: chat client (no schema diff in #617) and the full break-check step; covered by the task's integration test.

### Tasks
| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| breaking-change-base-prisma-client-1.1 | — | account-consistency-6.3 | |

### Breaking Change Safety
Safe to deploy standalone: yes (gate tooling only; no contract paths).

### Decision Log
- Alternative rejected: tolerate tsc type errors when declarations were emitted — weaker, could mask real breakage.
