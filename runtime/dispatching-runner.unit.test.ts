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
  it("warns only once for the same unknown value", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 3; i++) {
      expect(resolveRuntime({ SHIPWRIGHT_AGENT_RUNTIME: "warn-once-x" })).toBe(
        "claude",
      );
    }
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
  it("passes every runner argument through to the selected adapter", async () => {
    let received: unknown[] = [];
    const claude = (async (...args: unknown[]) => {
      received = args;
      return { result: "ok" };
    }) as unknown as DispatchableRunner;
    const run = createDispatchingRunner({
      runners: { claude },
      getEnv: () => ({}),
    });
    const onProgress = () => {};
    const signal = new AbortController().signal;
    const extraEnv = { FOO: "bar" };
    const onEarlySessionId = () => {};
    const args = [
      "hi",
      "session-1",
      onProgress,
      signal,
      extraEnv,
      onEarlySessionId,
    ] as unknown as Parameters<DispatchableRunner>;
    await run(...args);
    expect(received).toHaveLength(6);
    expect(received).toEqual([...args]);
    for (let i = 0; i < args.length; i++) expect(received[i]).toBe(args[i]);
  });
});
