# Spec: github-app-full-scope-tokens

An agent can run several GitHub Apps, one per org. Today it can end up with no GitHub token at all, and every `gh` call fails with `credential broker: no credential available for this request (HTTP 503)`.

## Requirements
- A token is minted for every installation, at boot and on every refresh.
- The agent's repo list never refuses a mint, drops an org's token, or clears the default token. Tokens are not restricted to the agent's repos.
- A suspended or failing installation never stops auth from starting; the others still get tokens and the failing one shows as broken.
- A refresh that skips a broken installation keeps its last good token.
- An empty broker says so in its error message.

## Decisions
- `gh` repo scope is the installation's repo selection on GitHub. `git` keeps the broker's repo policy.
