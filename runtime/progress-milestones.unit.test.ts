/**
 * Tests for agent/src/runtime/progress-milestones.ts
 *
 * Strategy: call phaseForBlock directly with plain content-block objects.
 * The load-bearing invariant under test — `block.input` must never be read —
 * is verified both via string-absence assertions and via a `Proxy`/getter
 * trap that throws if `input` is ever accessed, proving the code path
 * genuinely never touches it (not just that it doesn't leak downstream).
 */

import { describe, expect, test } from "bun:test";
import type { ProgressPhase } from "@app-vitals/agent-lib/progress-phases";
import { neutralToolName, phaseForBlock } from "./progress-milestones.ts";

describe("phaseForBlock — thinking / text blocks", () => {
  test("maps a thinking block to the thinking phase", () => {
    expect(phaseForBlock({ type: "thinking", thinking: "hmm" })).toBe(
      "thinking",
    );
  });

  test("maps a text block to the writing phase", () => {
    expect(phaseForBlock({ type: "text", text: "Here you go." })).toBe(
      "writing",
    );
  });
});

describe("phaseForBlock — reading tools", () => {
  for (const name of ["Read", "NotebookRead"]) {
    test(`maps ${name} to the reading phase`, () => {
      expect(phaseForBlock({ type: "tool_use", name, input: {} })).toBe(
        "reading",
      );
    });
  }
});

describe("phaseForBlock — searching tools", () => {
  for (const name of ["Grep", "Glob"]) {
    test(`maps ${name} to the searching phase`, () => {
      expect(phaseForBlock({ type: "tool_use", name, input: {} })).toBe(
        "searching",
      );
    });
  }
});

describe("phaseForBlock — web tools", () => {
  for (const name of ["WebSearch", "WebFetch"]) {
    test(`maps ${name} to the web phase`, () => {
      expect(phaseForBlock({ type: "tool_use", name, input: {} })).toBe("web");
    });
  }
});

describe("phaseForBlock — editing tools", () => {
  for (const name of ["Edit", "Write", "NotebookEdit"]) {
    test(`maps ${name} to the editing phase`, () => {
      expect(phaseForBlock({ type: "tool_use", name, input: {} })).toBe(
        "editing",
      );
    });
  }
});

describe("phaseForBlock — running tools", () => {
  for (const name of ["Bash", "KillShell", "BashOutput"]) {
    test(`maps ${name} to the running phase`, () => {
      expect(phaseForBlock({ type: "tool_use", name, input: {} })).toBe(
        "running",
      );
    });
  }
});

describe("phaseForBlock — delegating tools", () => {
  for (const name of ["Agent", "Task", "AgentWait"]) {
    test(`maps ${name} to the delegating phase`, () => {
      expect(phaseForBlock({ type: "tool_use", name, input: {} })).toBe(
        "delegating",
      );
    });
  }
});

describe("phaseForBlock — planning tools", () => {
  for (const name of ["TodoWrite", "ExitPlanMode", "EnterPlanMode"]) {
    test(`maps ${name} to the planning phase`, () => {
      expect(phaseForBlock({ type: "tool_use", name, input: {} })).toBe(
        "planning",
      );
    });
  }
});

describe("phaseForBlock — generic fallback", () => {
  test("maps an mcp__*-prefixed tool name to the generic tool phase", () => {
    expect(
      phaseForBlock({
        type: "tool_use",
        name: "mcp__linear__create_issue",
        input: {},
      }),
    ).toBe("tool");
  });

  test("maps an unrecognized tool name to the generic tool phase", () => {
    expect(
      phaseForBlock({ type: "tool_use", name: "SomeFutureTool", input: {} }),
    ).toBe("tool");
  });

  test("never throws for an unknown tool name — always returns a phase", () => {
    expect(() =>
      phaseForBlock({ type: "tool_use", name: "", input: {} }),
    ).not.toThrow();
    expect(phaseForBlock({ type: "tool_use", name: "", input: {} })).toBe(
      "tool",
    );
  });
});

describe("phaseForBlock — unmapped block types", () => {
  test("returns undefined for a tool_result block (out of scope)", () => {
    expect(
      phaseForBlock({
        type: "tool_result",
        tool_use_id: "tu_1",
        content: "ok",
      } as never),
    ).toBeUndefined();
  });
});

// ─── The load-bearing invariant: block.input is NEVER read ──────────────────

describe("phaseForBlock — never reads block.input", () => {
  test("phase output never contains secret/path substrings embedded in input", () => {
    const forbidden = ["/home/alice/.ssh/id_rsa", "sk-fake-12345"];
    const block = {
      type: "tool_use" as const,
      name: "Bash",
      input: {
        command: "cat /home/alice/.ssh/id_rsa",
        api_key: "sk-fake-12345",
      },
    };
    const phase = phaseForBlock(block);
    expect(phase).toBe("running");
    for (const secret of forbidden) {
      expect(String(phase)).not.toContain(secret);
    }
  });

  test("throws if `input` is ever accessed — proves the code path never reads it", () => {
    let accessed = false;
    const block = {
      type: "tool_use" as const,
      name: "Read",
      get input() {
        accessed = true;
        throw new Error("block.input must never be read by phaseForBlock");
      },
    };

    const phase = phaseForBlock(block);

    expect(accessed).toBe(false);
    expect(phase).toBe("reading");
  });

  test("throws-on-access input still works for an unrecognized tool name (generic fallback path)", () => {
    let accessed = false;
    const block = {
      type: "tool_use" as const,
      name: "SomeFutureTool",
      get input() {
        accessed = true;
        throw new Error("block.input must never be read by phaseForBlock");
      },
    };

    const phase = phaseForBlock(block);

    expect(accessed).toBe(false);
    expect(phase).toBe("tool");
  });
});

describe("neutralToolName", () => {
  test.each<[string, ProgressPhase]>([
    ["command_execution", "running"],
    ["file_change", "editing"],
    ["web_search", "web"],
  ])("%s maps to phase %s", (kind, phase) => {
    const name = neutralToolName(kind);
    expect(phaseForBlock({ type: "tool_use", name })).toBe(phase);
  });

  test("mcp_tool_call sanitizes identifiers and falls to the generic phase", () => {
    const name = neutralToolName("mcp_tool_call", "git hub", "list.prs");
    expect(name).toBe("mcp__git_hub__list_prs");
    expect(phaseForBlock({ type: "tool_use", name })).toBe("tool");
  });

  test("collab_tool_call maps spawn/wait to delegating names", () => {
    expect(neutralToolName("collab_tool_call", undefined, "spawn_agent")).toBe(
      "Agent",
    );
    expect(neutralToolName("collab_tool_call", undefined, "wait")).toBe(
      "AgentWait",
    );
    expect(
      neutralToolName("collab_tool_call", undefined, "close_agent"),
    ).toBeUndefined();
  });

  test("mcp_tool_call on server multi_agent_v1 maps spawn/wait like collab", () => {
    expect(
      neutralToolName("mcp_tool_call", "multi_agent_v1", "spawn_agent"),
    ).toBe("Agent");
    expect(neutralToolName("mcp_tool_call", "multi_agent_v1", "wait")).toBe(
      "AgentWait",
    );
    // Other multi_agent_v1 tools keep their MCP name (generic phase).
    expect(
      neutralToolName("mcp_tool_call", "multi_agent_v1", "close_agent"),
    ).toBe("mcp__multi_agent_v1__close_agent");
  });

  test("non-tool kinds have no name", () => {
    expect(neutralToolName("agent_message")).toBeUndefined();
    expect(neutralToolName(undefined)).toBeUndefined();
  });
});
