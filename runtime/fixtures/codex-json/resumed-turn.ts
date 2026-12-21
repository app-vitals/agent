/**
 * Hand-built `codex exec resume --json` transcript: the resumed thread
 * re-announces the same thread id, then completes one turn.
 */
export const THREAD_ID = "019a0000-0000-7000-8000-000000000001";

export const lines: string[] = [
  JSON.stringify({ type: "thread.started", thread_id: THREAD_ID }),
  JSON.stringify({ type: "turn.started" }),
  JSON.stringify({
    type: "item.completed",
    item: { id: "item_0", type: "agent_message", text: "Resumed." },
  }),
  JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 1500, cached_input_tokens: 1400, output_tokens: 25 },
  }),
];
