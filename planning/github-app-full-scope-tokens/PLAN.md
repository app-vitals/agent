# Plan: github-app-full-scope-tokens

Every GitHub App installation must always get a token, at boot and on every refresh. Nothing about the agent's repo list may refuse a mint, drop an org's token, or stop auth from starting.

## Problem
Two independent failures left the credential broker with no tokens, so every `gh` call returned `credential broker: no credential available for this request (HTTP 503)`:
1. **Repo limit.** Tokens are minted with the `repositories` parameter set to the agent's repos for that owner plus its plugin marketplace repos. An owner with no listed repos (or more than 500) is refused (`RepoLimitError`), which drops that org's token and, when it is the default installation's owner, the default token too.
2. **Boot failure.** A suspended installation made GitHub App auth fail at startup (`GitHub App auth startup failed: This installation has been suspended`). The runtime retries every config-sync tick and fails the same way, so no tokens are ever published.

A third gap made the first worse: `writeInstallationTokens` skips `broken` installations without listing them in `failedOwners`, so `AppTokenStore.apply` drops their last good token at once.

## Design
- **Unrestricted tokens (decision confirmed by requester).** Installation tokens are minted with no `repositories` parameter. The installation's own repo selection on GitHub is the boundary for `gh`. The `git` route still enforces the agent's repo list in the broker. Marketplace repos need no special handling.
- **Remove the repo-limit machinery** in one change: `runtime/github-token-repo-limits.ts` and its tests, `RepoLimitError` handling in `github-installations.ts` and `setup-github-auth.ts`, the `getRepoLimits` plumbing in `github-auth-deps.ts`, `clearDefault` in `credential-broker-app-tokens.ts`, and any marketplace-source plumbing that only fed the limit. All callers go in the same PR, so there is no broken intermediate state.
- **Boot degrades, never fails.** A suspended, rejected or otherwise failing installation is skipped (marked `broken` on the Access card); auth activates with whatever minted. Only "no installation minted at all" keeps retrying.
- **Keep last good token.** A broken or failed installation keeps its last good token in the broker until it is replaced (it expires on its own); it is never dropped just because the current refresh skipped it.
- **Clear 503.** When the broker holds no token at all, the message says so and points at the Access card, instead of the generic `no credential available`.
- **Not doing:** a broker-side `gh` repo policy (parsing REST/GraphQL is unreliable, see `docs/credential-broker-gh-spike.md`); new Access card states (refusals no longer exist).

## Decision Log
- `gh` repo scope after the limit is removed: accepted as installation-scoped (confirmed by requester).
- Requester clarified the goal is a token for every installation; the repo limit is removed rather than kept as a non-refusing restriction.
- Dependency edges are plain, not `@released`: recent tasks in this repo have no `releasedAt`, so a released gate would block forever.
- The boot failure path (where the suspended error is thrown) was read from code, not reproduced; GFS-1.1 starts by reproducing it.

## Tasks
| Task | Depends on | Blocks | Safe standalone |
|---|---|---|---|
| github-app-full-scope-tokens-1.1 | - | 1.3 | yes (additive behavior) |
| github-app-full-scope-tokens-1.2 | - | 1.3 | yes |
| github-app-full-scope-tokens-1.3 | 1.1, 1.2 | 1.4 | yes (callers and definitions removed together) |
| github-app-full-scope-tokens-1.4 | 1.3 | - | yes (docs) |
| github-app-full-scope-tokens-1.5 | - | - | yes |

```
[START]
  ├─ 1.1 boot degrades (no deps)
  ├─ 1.2 keep last good token (no deps)
  │     └─ 1.3 remove repo limit (needs 1.1, 1.2)
  │           └─ 1.4 docs (needs 1.3)
  └─ 1.5 clear empty-broker message (no deps)
```
