/**
 * Hand-built transcript where the stream's usage totals are CUMULATIVE per
 * thread: turn 2 reports turn 1's tokens plus its own. Includes reasoning
 * tokens and one tool call per turn.
 */
export const THREAD_ID = "019a0000-0000-7000-8000-000000000002";

export const lines: string[] = [
  JSON.stringify({ type: "thread.started", thread_id: THREAD_ID }),
  JSON.stringify({ type: "turn.started" }),
  JSON.stringify({
    type: "item.started",
    item: { id: "item_0", type: "command_execution", command: "ls" },
  }),
  JSON.stringify({
    type: "item.completed",
    item: { id: "item_0", type: "command_execution", command: "ls" },
  }),
  JSON.stringify({
    type: "turn.completed",
    usage: {
      input_tokens: 1200,
      cached_input_tokens: 1000,
      output_tokens: 40,
      reasoning_output_tokens: 10,
    },
  }),
  JSON.stringify({ type: "turn.started" }),
  JSON.stringify({
    type: "item.completed",
    item: { id: "item_1", type: "agent_message", text: "Second." },
  }),
  JSON.stringify({
    type: "turn.completed",
    usage: {
      input_tokens: 2000,
      cached_input_tokens: 1700,
      output_tokens: 100,
      reasoning_output_tokens: 30,
    },
  }),
];
