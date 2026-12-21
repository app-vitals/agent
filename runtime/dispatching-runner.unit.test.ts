import { describe, expect, it, spyOn } from "bun:test";
import {
  createDispatchingRunner,
  type DispatchableRunner,
  resolveRuntime,
  RuntimeUnavailableError,
} from "./dispatching-runner.ts";

function fake(tag: string): DispatchableRunner {
  return (async () => ({ result: tag })) as unknown as DispatchableRunner;
}

describe("resolveRuntime", () => {
  it("defaults to claude when unset or empty", () => {
    expect(resolveRuntime({})).toBe("claude");
    expect(resolveRuntime({ SHIPWRIGHT_AGENT_RUNTIME: " " })).toBe("claude");
  });
  it("accepts claude and codex, case-insensitively", () => {
    expect(resolveRuntime({ SHIPWRIGHT_AGENT_RUNTIME: "codex" })).toBe("codex");
    expect(resolveRuntime({ SHIPWRIGHT_AGENT_RUNTIME: "Claude" })).toBe(
      "claude",
    );
  });
  it("treats an unknown value as claude and logs a warning", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveRuntime({ SHIPWRIGHT_AGENT_RUNTIME: "gemini-x" })).toBe(
      "claude",
    );
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("createDispatchingRunner", () => {
  it("fails with a clear error when the selected runtime has no adapter", async () => {
    const run = createDispatchingRunner({
      runners: { claude: fake("claude") },
      getEnv: () => ({ SHIPWRIGHT_AGENT_RUNTIME: "codex" }),
    });
    await expect(run("hi")).rejects.toBeInstanceOf(RuntimeUnavailableError);
    await expect(run("hi")).rejects.toThrow(/codex adapter/);
  });
});
