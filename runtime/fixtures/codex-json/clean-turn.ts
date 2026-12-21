/**
 * Hand-built `codex exec --json` transcript for a clean fresh turn (thread
 * start, one agent message, turn completed with usage). Hand-authored per the
 * Codex 0.179.0 JSONL event schema; replace with real captures when available.
 */
export const THREAD_ID = "019a0000-0000-7000-8000-000000000001";

export const lines: string[] = [
  JSON.stringify({ type: "thread.started", thread_id: THREAD_ID }),
  JSON.stringify({ type: "turn.started" }),
  JSON.stringify({
    type: "item.completed",
    item: { id: "item_0", type: "agent_message", text: "Done." },
  }),
  JSON.stringify({
    type: "turn.completed",
    usage: {
      input_tokens: 1200,
      cached_input_tokens: 1000,
      output_tokens: 40,
    },
  }),
];
