# agent-platform

Skills for agents running on the agent platform: inspecting their own configuration and runs, diagnosing cron behaviour, and reporting progress to Slack.

## Skills

- `agent-admin`: read an agent's config and runs, and manage its own cron jobs via the platform admin API.
- `investigate-cron`: diagnose why a cron run behaved unexpectedly, using the run record and session transcript.
- `slack-say`: post a one-line progress update into the Slack thread or channel a run started from.

## Install

```
codex plugin marketplace add app-vitals/agent
codex plugin add agent-platform@app-vitals-agent
```
