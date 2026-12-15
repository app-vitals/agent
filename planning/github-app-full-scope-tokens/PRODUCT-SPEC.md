# Spec: github-app-full-scope-tokens

An agent can run several GitHub Apps, one per org. Today it can end up with no GitHub token at all, and every `gh` call fails with `credential broker: no credential available for this request (HTTP 503)`.

## Requirements
- A token is minted for every installation with listed repos, at boot and on every refresh, and as soon as the agent's repo list changes.
- Tokens stay scoped to the agent's repos plus its marketplace repos. An owner with no listed repos (or more than 500) is skipped quietly, without refusing a mint, dropping another owner's token, or clearing the default token (unless the default installation's owner is the empty one).
- A suspended or failing installation never stops auth from starting; the others still get tokens and the failing one shows as broken.
- A refresh that skips a broken installation keeps its last good token.
- An empty broker says so in its error message.

## Decisions
- `gh` stays scoped by the token's repo list. `git` keeps the broker's repo policy.
