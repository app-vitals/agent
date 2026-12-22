/**
 * agent/src/runtime/progress-milestones.ts
 * Maps a single `content` block from an `assistant` `stream-json` message to
 * a generic `ProgressPhase` (see `@app-vitals/agent-lib/progress-phases`).
 *
 * LOAD-BEARING INVARIANT: `block.input` is never read here — not logged, not
 * inspected, not passed to any function. Tool inputs can carry absolute
 * filesystem paths, secrets, command lines, or URLs; none of that may ever
 * leave the agent process via this code path. Phase is derived from
 * `block.type` and `block.name` (the tool name) ONLY. Do not add any code
 * here that touches `block.input`.
 */

import type { ProgressPhase } from "@app-vitals/agent-lib/progress-phases";

/**
 * The shape of one entry in an `assistant` message's `content` array, as
 * emitted by `claude -p --output-format stream-json --verbose`. `input` is
 * intentionally typed as `unknown` and MUST NOT be read by this module — see
 * the file-level invariant above.
 */
export interface ContentBlock {
  type: string;
  name?: string;
  input?: unknown;
  /** Other block-type-specific fields (e.g. `thinking`, `text`) — never read. */
  [key: string]: unknown;
}

/** Tool names (exact match) mapped to their progress phase. */
const TOOL_PHASE_MAP: Record<string, ProgressPhase> = {
  // Reading: pulling in a known file's full contents.
  Read: "reading",
  NotebookRead: "reading",
  // Searching: looking for something across the codebase by pattern/name,
  // distinct from "reading" a specific known file.
  Grep: "searching",
  Glob: "searching",
  // Web: leaving the local filesystem/codebase entirely.
  WebSearch: "web",
  WebFetch: "web",
  // Editing: mutating files.
  Edit: "editing",
  Write: "editing",
  NotebookEdit: "editing",
  // Running: shell/process execution.
  Bash: "running",
  KillShell: "running",
  BashOutput: "running",
  // Delegating: dispatching work to a subagent.
  Agent: "delegating",
  Task: "delegating",
  // Waiting on subagents (Codex `wait`), neutral name from `neutralToolName`.
  AgentWait: "delegating",
  // Planning: todo/plan-mode bookkeeping tools.
  TodoWrite: "planning",
  ExitPlanMode: "planning",
  EnterPlanMode: "planning",
};

/**
 * Generic fallback phase for any tool_use block whose name isn't recognized —
 * covers both `mcp__*`-prefixed MCP tools and any other unmapped tool name.
 */
const GENERIC_TOOL_PHASE: ProgressPhase = "tool";

/**
 * Resolve the ProgressPhase for a single `assistant` content block. Returns
 * `undefined` for block types this module doesn't map (e.g. `tool_result`,
 * which only ever appears in `user` messages and is out of scope here).
 *
 * Never throws and never returns `undefined` for a `tool_use` block,
 * regardless of tool name — new tools are added over time, so an unrecognized
 * name always falls back to the generic `"tool"` phase rather than being
 * dropped.
 */
export function phaseForBlock(block: ContentBlock): ProgressPhase | undefined {
  switch (block.type) {
    case "thinking":
      return "thinking";
    case "text":
      return "writing";
    case "tool_use":
      return TOOL_PHASE_MAP[block.name ?? ""] ?? GENERIC_TOOL_PHASE;
    default:
      return undefined;
  }
}

/**
 * Neutral tool names for non-Claude runtime item kinds, so telemetry and
 * progress map them through `TOOL_PHASE_MAP` with no runtime-specific code.
 * Only the item kind (and MCP server/tool identifiers) is consulted, never
 * item payloads such as commands, paths or queries.
 */
const ITEM_TOOL_NAMES: Record<string, string> = {
  command_execution: "Bash",
  file_change: "Edit",
  web_search: "WebSearch",
  todo_list: "TodoWrite",
};

/** Neutral tool name for a runtime item kind, or undefined if it is not a tool. */
export function neutralToolName(
  itemType: string | undefined,
  server?: string,
  tool?: string,
): string | undefined {
  if (
    itemType === "collab_tool_call" ||
    (itemType === "mcp_tool_call" && server === "multi_agent_v1")
  ) {
    if (tool === "spawn_agent") return "Agent";
    if (tool === "wait") return "AgentWait";
    if (itemType === "collab_tool_call") return undefined;
  }
  if (itemType === "mcp_tool_call") {
    const part = (v: string | undefined) =>
      (v ?? "unknown").replace(/[^A-Za-z0-9_-]/g, "_");
    return `mcp__${part(server)}__${part(tool)}`;
  }
  return itemType ? ITEM_TOOL_NAMES[itemType] : undefined;
}
