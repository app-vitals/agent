/**
 * Hand-built Codex `collab_tool_call` events in the shape the CLI emits
 * (each item arrives as started, then completed). The HITL smoke re-asserts
 * against recordings of the real CLI later.
 */
export const THREAD_ID = "019a0000-0000-7000-8000-000000000004";

const ev = (type: string, item: Record<string, unknown>) =>
  JSON.stringify({ type, item: { type: "collab_tool_call", ...item } });

const spawn = (id: string, prompt: string, status = "completed") => [
  ev("item.started", {
    id,
    tool: "spawn_agent",
    prompt,
    sender_thread_id: THREAD_ID,
    receiver_thread_ids: [],
    agents_states: {},
    status: "in_progress",
  }),
  ev("item.completed", {
    id,
    tool: "spawn_agent",
    prompt,
    sender_thread_id: THREAD_ID,
    receiver_thread_ids: status === "failed" ? [] : [`child_${id}`],
    agents_states: status === "failed" ? {} : { [`child_${id}`]: "running" },
    status,
  }),
];

const wait = (id: string) => [
  ev("item.started", { id, tool: "wait", status: "in_progress" }),
  ev("item.completed", { id, tool: "wait", status: "completed" }),
];

const init = JSON.stringify({ type: "thread.started", thread_id: THREAD_ID });

/** Two spawns in one turn, each mentioning a different skill, then a wait. */
export const twoSpawns: string[] = [
  init,
  ...spawn("item_1", "Run $shipwright:spec-compliance-reviewer on this diff"),
  ...spawn("item_2", "Use $shipwright:docs-refresher then $other:thing"),
  ...wait("item_3"),
];

export const noMention: string[] = [
  init,
  ...spawn("item_1", "Implement the change described above"),
];

export const failedSpawn: string[] = [
  init,
  ...spawn("item_1", "Run $shipwright:code-reviewer", "failed"),
];

const mcp = (type: string, item: Record<string, unknown>) =>
  JSON.stringify({
    type,
    item: { type: "mcp_tool_call", server: "multi_agent_v1", ...item },
  });

/**
 * The same spawn + wait surfaced as `mcp_tool_call` items on the
 * `multi_agent_v1` server, with the spawn prompt in `arguments`.
 */
export const mcpSpawnAndWait: string[] = [
  init,
  mcp("item.started", {
    id: "item_1",
    tool: "spawn_agent",
    arguments: { prompt: "Run $shipwright:code-reviewer on this diff" },
    status: "in_progress",
  }),
  mcp("item.completed", {
    id: "item_1",
    tool: "spawn_agent",
    arguments: { prompt: "Run $shipwright:code-reviewer on this diff" },
    status: "completed",
  }),
  mcp("item.started", {
    id: "item_2",
    tool: "spawn_agent",
    arguments: JSON.stringify({ prompt: "Implement the change" }),
    status: "in_progress",
  }),
  mcp("item.completed", {
    id: "item_2",
    tool: "spawn_agent",
    arguments: JSON.stringify({ prompt: "Implement the change" }),
    status: "completed",
  }),
  mcp("item.started", { id: "item_3", tool: "wait", status: "in_progress" }),
  mcp("item.completed", { id: "item_3", tool: "wait", status: "completed" }),
];
