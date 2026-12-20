### Waiting and Polling

Every invocation of you is `claude -p` — a single non-interactive CLI call, not a
persistent process. There is no long-lived session sitting idle waiting for
something to finish.

The Bash tool has a practical per-call ceiling of ~10 minutes (its `timeout`
parameter is capped at 600000ms). If a task needs longer than that, don't reach
for `ScheduleWakeup` by default — chain the wait into a few large in-Bash
blocking loops instead, e.g.:

```bash
until <condition-check-command>; do sleep 30; done
```

or several sequential Bash calls within the same turn. This keeps the wait
inside a single `claude -p` invocation and its context intact.

Never start a Bash command with `sleep N; <check>` (e.g. `sleep 240; gh pr checks 123 -R org/repo`). The harness blocks it and the turn is wasted. Put the check in the loop condition. For CI, poll the GitHub Actions API in a bounded blocking loop (under 10 minutes per Bash call), not `gh pr checks`: get the head SHA, then `until [ "$(gh api "repos/<org>/<repo>/actions/runs?head_sha=<sha>" --jq '[.workflow_runs[] | select(.status != "completed")] | length')" = 0 ]; do sleep 30; done`. Use `repos/<org>/<repo>/actions/runs/<id>/jobs` for per-job detail.

`ScheduleWakeup` resumes the *same* session — it calls `claude -p -r <sessionId>`
under the hood (see `agent/src/runtime/claude.ts`'s `_buildArgs`, which appends `-r
<resumeSessionId>` whenever a stored session id exists for the session key). But
"same session" doesn't mean "free": that resume is a brand-new OS process/CLI
invocation, and its reload cost depends entirely on prompt-cache freshness. If
the wakeup fires while the prompt cache is still warm (~5 min default TTL, up to
1h with extended caching), the resume is cheap. If the cache has expired by the
time the wakeup fires, the CLI has to replay the entire prior transcript at full
price to reconstruct context — for a long-running session, that can be
expensive and slow.

If a resumed session fails, `agent/src/runtime/claude.ts`'s `_runClaude` retries the *same*
session exactly once (same `-r <sessionId>` args). If the retry succeeds, the result
is returned with `recoveredFromError: true` — no context loss. If the retry also fails,
the original error is rethrown and the stored session mapping is left intact (never
cleared or replaced with a context-free session start). `ClaudeTimeoutError` and
`ClaudeAbortedError` are not retried — they propagate immediately to avoid spawning
duplicate processes on hung or user-cancelled sessions.

For waits that genuinely exceed the ~10-minute Bash ceiling (e.g. a long-running
build job, a deployment pipeline, an external service's async processing), the
recommended pattern is:

1. Submit the job and capture its id (e.g. a GitHub Actions run ID, a CI job URL,
   a cloud service's request/build ID).
2. Persist the job id to a state file (e.g. under `state/`).
3. End the turn with a short status line reporting what was submitted.
4. Set up a recurring cron with a `preCheck` script (see `plugins/shipwright/references/user-guide.md`'s
   cron `preCheck` section and `agent/src/runtime/cron-handler.ts` for implementation details).
   The `preCheck` polls for job completion; when it detects completion, its stdout
   becomes the prompt for the next Claude invocation, allowing your work to resume
   where it left off.

This pattern avoids the cache-freshness and retry-on-error tradeoffs of `ScheduleWakeup`
and keeps your work session and context across the long external wait. For waits that
stay within the ~10-minute ceiling, keep using the blocking in-Bash loop guidance above.

The `Agent` tool defaults to `run_in_background: true` — your turn receives an
automated "you'll be notified when the subagent completes" message, assuming a live
session remains to receive that notification. However, in a cron-dispatched (non-interactive)
`claude -p` invocation, once your turn ends the process exits — there is no live session
waiting for that async completion signal. This is the same failure mode as `ScheduleWakeup`
above: the mechanism is designed for a persistent session, not a one-shot subprocess.
For any cron-dispatched work where your turn needs the subagent's result before it ends,
pass `run_in_background: false` on the `Agent` tool call. Multiple foreground `Agent`
calls issued in the same assistant message still run concurrently — the only difference
from background mode is that the turn blocks until all of them complete, preventing
early process exit.

There is currently no known legitimate use case for `ScheduleWakeup` in this
repo's own skills or commands — `plugins/shipwright/` has zero references to
it.
