Codex stores session transcripts as rollout files under
`${CODEX_HOME:-$HOME/.codex}/sessions/YYYY/MM/DD/rollout-<timestamp>-<session-id>.jsonl`.
They are grouped by date, not by working directory, so there is no per-directory
encoding. Search the date folders that cover the run.

```bash
TRANSCRIPT_DIR="${CODEX_HOME:-$HOME/.codex}/sessions"
echo "Transcript directory: $TRANSCRIPT_DIR"
find "$TRANSCRIPT_DIR" -name 'rollout-*.jsonl' 2>/dev/null | sort | tail -20
```

Example: a run on 2026-03-05 for session `0195a1b2-...` lives at
`~/.codex/sessions/2026/03/05/rollout-2026-03-05T14-02-11-0195a1b2-....jsonl`.
Each line is a JSON object with a `type` (`session_meta`, `response_item`,
`event_msg`, `turn_context`) and a `payload`; the first line is `session_meta`
and carries the session id and working directory.
