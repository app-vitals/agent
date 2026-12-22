import { describe, expect, it } from "bun:test";
import { resolvePluginManager } from "./resolve.ts";
import type { PluginExecFn } from "./types.ts";

const execFn: PluginExecFn = async () => ({ stdout: "", exitCode: 0 });
const base = { execFn, cwd: "/tmp" };

describe("resolvePluginManager", () => {
  it("selects the Codex manager for runtime codex", () => {
    const m = resolvePluginManager({
      ...base,
      env: { SHIPWRIGHT_AGENT_RUNTIME: "codex", HOME: "/h" },
    });
    expect(m.runtime).toBe("codex");
    expect(m.stateDir).toContain("/h/.codex");
  });

  it("honours CODEX_HOME", () => {
    const m = resolvePluginManager({
      ...base,
      env: { SHIPWRIGHT_AGENT_RUNTIME: "codex", CODEX_HOME: "/cx" },
    });
    expect(m.stateDir).toContain("/cx");
  });

  it("selects Claude for claude, unset and unknown runtimes", () => {
    for (const rt of ["claude", undefined, "bogus"]) {
      const m = resolvePluginManager({
        ...base,
        env: { SHIPWRIGHT_AGENT_RUNTIME: rt, HOME: "/h" },
      });
      expect(m.runtime).toBe("claude");
    }
  });

  it("passes the runtime to an injected factory", () => {
    let seen = "";
    resolvePluginManager(
      { ...base, env: { SHIPWRIGHT_AGENT_RUNTIME: "codex" } },
      (rt) => {
        seen = rt;
        return {} as never;
      },
    );
    expect(seen).toBe("codex");
  });
});
