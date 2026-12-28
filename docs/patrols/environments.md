# Environments patrol

Open items, highest priority first.

- **No preview environment** — a bring-up entry point exists but no CI job runs tests against it (`runtime/package.json`)
  - **Why:** A preview environment lets every PR's source run as a whole stack and be tested before merge, so integration breakage shows up in the PR rather than after it.
  - **To pass:** Two parts, both required. (1) A bring-up entry point that starts the stack from the checked-out source: a compose file (docker-compose*.yml, compose.yml), Tiltfile or skaffold.yaml, a preview/ directory, or a preview, up or stack target in a Makefile, Taskfile or package.json scripts. (2) One CI workflow that runs that entry point (docker compose up, tilt ci, skaffold run, or make/task/npm run preview|up|stack) and also runs the smoke or e2e layer (e2e, smoke, playwright or cypress).
  - **Fit to this repo:** Choose the smallest setup that brings this repo's stack up from the PR's source: a compose file or a task target, plus a CI workflow that runs it and then the smoke or e2e tests. Any shape that does this passes; do not copy another project's setup.
  - **Waiver:** If this check does not apply to this repo, waive it under `suppressions:` in .shipwright/suppressions.yml: `- {rule: environment, match: {check: preview-environment}, status: false_positive, reason: "why it does not apply", addedBy: "your-handle", date: YYYY-MM-DD}`. Set date to the day you add it. To defer it instead, use status: accepted_risk and add expires: YYYY-MM-DD. Waived checks create no finding or task.

## Waived checks

- **staged-canary** — Publishes releases; nothing is deployed from this repo.
