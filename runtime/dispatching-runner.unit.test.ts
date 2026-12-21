import { describe, expect, it, spyOn } from "bun:test";
import {
  createDispatchingRunner,
  type DispatchableRunner,
  RUNTIME_ENV_KEY,
  resolveRuntime,
  RuntimeUnavailableError,
  revertRemovedRuntimeEnv,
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

describe("revertRemovedRuntimeEnv", () => {
  it("deletes the key when the bundle omits it", () => {
    const env: Record<string, string | undefined> = {
      [RUNTIME_ENV_KEY]: "codex",
    };
    expect(revertRemovedRuntimeEnv({}, env)).toEqual([RUNTIME_ENV_KEY]);
    expect(RUNTIME_ENV_KEY in env).toBe(false);
    expect(resolveRuntime(env)).toBe("claude");
  });
  it("deletes a value the entrypoint applied before the server started", () => {
    // The entrypoint applied a bundle with codex before spawning the server,
    // so process.env holds codex at boot. A later bundle without the key
    // must not restore it.
    const env: Record<string, string | undefined> = {
      [RUNTIME_ENV_KEY]: "codex",
    };
    revertRemovedRuntimeEnv({ [RUNTIME_ENV_KEY]: "codex" }, env);
    expect(revertRemovedRuntimeEnv({}, env)).toEqual([RUNTIME_ENV_KEY]);
    expect(env[RUNTIME_ENV_KEY]).toBeUndefined();
    expect(resolveRuntime(env)).toBe("claude");
  });
  it("leaves the key alone when the bundle has it, and reports nothing when it is already unset", () => {
    const env: Record<string, string | undefined> = {
      [RUNTIME_ENV_KEY]: "codex",
    };
    expect(
      revertRemovedRuntimeEnv({ [RUNTIME_ENV_KEY]: "codex" }, env),
    ).toEqual([]);
    expect(env[RUNTIME_ENV_KEY]).toBe("codex");
    const empty: Record<string, string | undefined> = {};
    expect(revertRemovedRuntimeEnv({}, empty)).toEqual([]);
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
