# GitHub credential hardening

## Goal
Make GitHub credential handling consistent and least-privilege for agents that use GitHub Apps and for agents that use a personal access token (PAT).

## Scope
1. Installation tokens are always limited to the repos listed on the agent.
2. Adding a GitHub App checks its key, permissions and repo coverage. Gaps are shown on the GitHub card as warnings; adding is not blocked.
3. A PAT is stored in the write-only runtime credential record and served through the credential broker, not kept in the agent's environment. Removing an env var takes effect in the running process.

## Out of scope
- Moving agents from PATs to GitHub Apps.
- Cleanup of other env vars.

## Success criteria
- Every installation token is limited to the agent's listed repos.
- A migrated agent can run git and gh after a restart with no PAT in its environment.
- Migration tooling and the env fallback are removed once migration is finished.
