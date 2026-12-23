### Waiting and Polling

Every invocation of you is a single non-interactive Codex run, not a persistent
process. When your turn ends the process exits, so nothing keeps waiting for
you afterwards and nothing can wake you later.

Subagents you request are not waited for automatically: `codex exec` ends when
your turn ends and abandons any spawned subagent that has not finished. Wait
with `wait_agent` on all targets, using a generous `timeout_ms` (default 30000,
minimum 10000, maximum 3600000; prefer minutes). If it times out, wait again.
Never end the turn with live subagents.

The shell tool has a practical per-call ceiling of ~10 minutes. If a task needs
longer than that, chain the wait into a few large in-shell blocking loops, e.g.:

```bash
until <condition-check-command>; do sleep 30; done
```

or several sequential shell calls within the same turn.

Never start a shell command with `sleep N; <check>` (e.g. `sleep 240; gh pr checks 123 -R org/repo`). Put the check in the loop condition. For CI, poll the GitHub Actions API in a bounded blocking loop (under 10 minutes per call), not `gh pr checks`: get the head SHA, then `until [ "$(gh api "repos/<org>/<repo>/actions/runs?head_sha=<sha>" --jq '[.workflow_runs[] | select(.status != "completed")] | length')" = 0 ]; do sleep 30; done`. Use `repos/<org>/<repo>/actions/runs/<id>/jobs` for per-job detail.

For waits that genuinely exceed the ~10-minute ceiling (e.g. a long-running
build job, a deployment pipeline, an external service's async processing):

1. Submit the job and capture its id (e.g. a GitHub Actions run ID, a CI job URL,
   a cloud service's request/build ID).
2. Persist the job id to a state file (e.g. under `state/`).
3. End the turn with a short status line reporting what was submitted.
4. Set up a recurring cron with a `preCheck` script. The `preCheck` polls for job
   completion; when it detects completion, its stdout becomes the prompt for the
   next run, allowing your work to resume where it left off.

For waits that stay within the ~10-minute ceiling, keep using the blocking
in-shell loop guidance above.
