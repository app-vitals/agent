/**
 * Hand-built `codex exec resume --json` transcript for the thread in
 * `cumulative-turns.ts`: its totals continue from that run's final totals
 * (input 2000, cached 1700, output 100, reasoning 30).
 */
export const THREAD_ID = "019a0000-0000-7000-8000-000000000002";

export const lines: string[] = [
  JSON.stringify({ type: "thread.started", thread_id: THREAD_ID }),
  JSON.stringify({ type: "turn.started" }),
  JSON.stringify({
    type: "item.completed",
    item: { id: "item_0", type: "agent_message", text: "Resumed." },
  }),
  JSON.stringify({
    type: "turn.completed",
    usage: {
      input_tokens: 2600,
      cached_input_tokens: 2200,
      output_tokens: 130,
      reasoning_output_tokens: 40,
    },
  }),
];
