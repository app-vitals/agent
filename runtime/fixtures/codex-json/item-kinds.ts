/** Hand-built transcript exercising every Codex item type the mapper knows. */
export const THREAD_ID = "019a0000-0000-7000-8000-000000000003";

const item = (type: string, extra: Record<string, unknown> = {}, id = type) =>
  JSON.stringify({
    type: "item.completed",
    item: { id: `item_${id}`, type, ...extra },
  });

export const lines: string[] = [
  JSON.stringify({ type: "thread.started", thread_id: THREAD_ID }),
  item("reasoning", { text: "thinking" }),
  item("command_execution", { command: "cat /etc/secret" }),
  item("file_change", {
    changes: [{ path: "/abs/secret.ts", kind: "update" }],
  }),
  item("mcp_tool_call", { server: "git hub", tool: "list.prs" }),
  item("web_search", { query: "private query" }),
  item("agent_message", { text: "All done." }),
  item("hologram", { text: "from the future" }, "unk"),
];
