# Plan: github-app-full-scope-tokens

Every GitHub App installation with listed repos gets a token, at boot and on every refresh. An owner with no listed repos is skipped without affecting any other owner's token, and boot never fails.

## Problem
Two independent failures left the credential broker with no tokens, so every `gh` call returned `credential broker: no credential available for this request (HTTP 503)`:
1. **Repo limit.** Tokens are minted with the `repositories` parameter set to the agent's repos for that owner plus its plugin marketplace repos. An owner with no listed repos (or more than 500) is refused (`RepoLimitError`), which drops that org's token and, when it is the default installation's owner, the default token too.
2. **Boot failure.** A suspended installation made GitHub App auth fail at startup (`GitHub App auth startup failed: This installation has been suspended`). The runtime retries every config-sync tick and fails the same way, so no tokens are ever published.

A third gap made the first worse: `writeInstallationTokens` skips `broken` installations without listing them in `failedOwners`, so `AppTokenStore.apply` drops their last good token at once.

## Design
- **Keep the repo limit (decision confirmed by requester).** Tokens stay restricted to the agent's repos plus its marketplace repos, so `gh` stays scoped and the `git` route keeps its broker repo policy. An owner with no listed repos (or more than 500) is skipped: no token for that owner, logged as an expected state rather than an error, and no effect on any other owner's token.
- **Mint as soon as the list changes.** The token manager already re-mints when an owner's repo list changes (cache keyed on the list), but only on the next refresh tick (up to 4 minutes). Config sync triggers a refresh when the agent's repos or marketplace sources change, so a skipped owner gets its token right after a repo is added.
- **Boot degrades, never fails.** A suspended, rejected or otherwise failing installation is skipped (marked `broken` on the Access card); auth activates with whatever minted. Only "no installation minted at all" keeps retrying.
- **Keep last good token.** A broken or failed installation keeps its last good token in the broker until it is replaced (it expires on its own); it is never dropped just because the current refresh skipped it.
- **Clear 503.** When the broker holds no token at all, the message says so and points at the Access card, instead of the generic `no credential available`.
- **Not doing:** removing the repo limit; a broker-side `gh` repo policy (parsing REST/GraphQL is unreliable, see `docs/credential-broker-gh-spike.md`); a new Access card state for a skipped owner (possible follow-up).

## Decision Log
- Repo limit: kept, after first planning its removal. An owner with no repos is skipped, not refused, and gets a token as soon as its repo list is adjusted (confirmed by requester). `gh` stays token-scoped.
- Reading the code showed an empty repo list only skips that owner (it clears the default token only when the default owner is the empty one); the empty broker in the incident came mainly from the boot failure.
- Dependency edges are plain, not `@released`: recent tasks in this repo have no `releasedAt`, so a released gate would block forever.
- The boot failure path (where the suspended error is thrown) was read from code, not reproduced; GFS-1.1 starts by reproducing it.

## Tasks
| Task | Depends on | Blocks | Safe standalone |
|---|---|---|---|
| github-app-full-scope-tokens-1.1 | - | 1.3 | yes (additive behavior) |
| github-app-full-scope-tokens-1.2 | - | 1.3 | yes |
| github-app-full-scope-tokens-1.3 | 1.1, 1.2 | 1.4 | yes |
| github-app-full-scope-tokens-1.4 | 1.3 | - | yes (docs) |
| github-app-full-scope-tokens-1.5 | - | - | yes |

```
[START]
  ├─ 1.1 boot degrades (no deps)
  ├─ 1.2 keep last good token (no deps)
  │     └─ 1.3 skip empty owners quietly, mint on repo-list change (needs 1.1, 1.2)
  │           └─ 1.4 docs (needs 1.3)
  └─ 1.5 clear empty-broker message (no deps)
```
