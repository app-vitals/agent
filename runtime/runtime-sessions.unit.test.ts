import { describe, expect, it } from "bun:test";
import type { RuntimeKind } from "./agent-run/types.ts";
import {
  liveRuntimeSessionStore,
  runtimeSessionKey,
  runtimeSessionStore,
  threadSessionHooks,
} from "./runtime-sessions.ts";

function memoryStore() {
  const map = new Map<string, string>();
  return {
    map,
    get: (k: string) => map.get(k),
    set: (k: string, id: string) => void map.set(k, id),
    clear: (k: string) => void map.delete(k),
  };
}

describe("runtimeSessionKey", () => {
  it("keeps the bare key for claude and prefixes other runtimes", () => {
    expect(runtimeSessionKey("claude", "slack:C1:1")).toBe("slack:C1:1");
    expect(runtimeSessionKey("codex", "slack:C1:1")).toBe("codex:slack:C1:1");
  });
});

describe("runtimeSessionStore", () => {
  it("returns the store itself for claude", () => {
    const store = memoryStore();
    expect(runtimeSessionStore(store, "claude")).toBe(store);
  });

  it("isolates codex ids from claude ids under the same session key", async () => {
    const store = memoryStore();
    const claude = runtimeSessionStore(store, "claude");
    const codex = runtimeSessionStore(store, "codex");
    await claude.set("k", "claude-uuid");
    expect(await codex.get("k")).toBeUndefined();
    await codex.set("k", "codex-thread");
    expect(await claude.get("k")).toBe("claude-uuid");
    expect(await codex.get("k")).toBe("codex-thread");
    await codex.clear?.("k");
    expect(await codex.get("k")).toBeUndefined();
    expect(await claude.get("k")).toBe("claude-uuid");
  });
});

describe("liveRuntimeSessionStore", () => {
  it("follows the runtime the resolver returns on each call", async () => {
    const store = memoryStore();
    let runtime: RuntimeKind = "codex";
    const live = liveRuntimeSessionStore(store, () => runtime);
    await live.set("k", "codex-thread");
    runtime = "claude";
    expect(await live.get("k")).toBeUndefined();
    await live.set("k", "claude-uuid");
    expect([...store.map.entries()].sort()).toEqual([
      ["codex:k", "codex-thread"],
      ["k", "claude-uuid"],
    ]);
  });
});

describe("threadSessionHooks", () => {
  it("writes and looks up thread sessions in the live runtime's namespace", async () => {
    const store = memoryStore();
    let runtime: RuntimeKind = "codex";
    const hooks = threadSessionHooks(store, () => runtime);
    await hooks.onSession("C1", "1.2", "codex-thread");
    expect([...store.map.keys()]).toEqual(["codex:C1:1.2"]);
    expect(await hooks.hasSession("C1:1.2")).toBe("codex-thread");
    runtime = "claude";
    expect(await hooks.hasSession("C1:1.2")).toBeUndefined();
    await hooks.onSession("C1", "1.2", "claude-uuid");
    expect(store.map.get("C1:1.2")).toBe("claude-uuid");
  });
});
