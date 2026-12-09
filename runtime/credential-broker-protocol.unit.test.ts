import { describe, expect, it } from "bun:test";
import {
  BROKER_RUNTIME_ENV_NAMES,
  encodeBrokerHandoff,
  parseBrokerHandoff,
  pickBrokerRuntimeEnv,
} from "./credential-broker-protocol.ts";

const KEY = "unit-fake-runtime-key-77";
const base = {
  apiUrl: "http://admin.test",
  agentId: "a1",
  apiKey: KEY,
  port: 3462,
};

describe("broker handoff", () => {
  it("round-trips as one line", () => {
    const line = encodeBrokerHandoff(base);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.trim().includes("\n")).toBe(false);
    expect(parseBrokerHandoff(line.trim())).toEqual(base);
  });

  it("round-trips an absolute workspaceDir", () => {
    const withWs = { ...base, workspaceDir: "/agent/workspace" };
    expect(parseBrokerHandoff(encodeBrokerHandoff(withWs).trim())).toEqual(
      withWs,
    );
  });

  it("round-trips an absolute ghSocketPath and omits it when unset", () => {
    const withSock = { ...base, ghSocketPath: "/run/agent/gh/gh.sock" };
    expect(parseBrokerHandoff(encodeBrokerHandoff(withSock).trim())).toEqual(
      withSock,
    );
    expect(encodeBrokerHandoff(base)).not.toContain("ghSocketPath");
  });

  it("accepts port 0 (ephemeral)", () => {
    expect(parseBrokerHandoff(JSON.stringify({ ...base, port: 0 })).port).toBe(
      0,
    );
  });

  it("rejects bad input without echoing it", () => {
    const cases = [
      "not json",
      "[]",
      JSON.stringify({ ...base, apiKey: "" }),
      JSON.stringify({ ...base, port: -1 }),
      JSON.stringify({ ...base, port: 70000 }),
      JSON.stringify({ ...base, port: 1.5 }),
      JSON.stringify({ apiUrl: "x", agentId: "y", port: 1 }),
      JSON.stringify({ ...base, workspaceDir: "relative/ws" }),
      JSON.stringify({ ...base, workspaceDir: 7 }),
      JSON.stringify({ ...base, ghSocketPath: "rel/gh.sock" }),
      JSON.stringify({ ...base, ghSocketPath: 7 }),
    ];
    for (const c of cases) {
      let msg = "";
      try {
        parseBrokerHandoff(c);
      } catch (err) {
        msg = (err as Error).message;
      }
      expect(msg).toMatch(/^credential-broker: /);
      expect(msg).not.toContain(KEY);
    }
  });
});

describe("broker runtime env allowlist", () => {
  it("allows exactly the task-store and chat tokens", () => {
    expect([...BROKER_RUNTIME_ENV_NAMES].sort()).toEqual([
      "SHIPWRIGHT_CHAT_SERVICE_TOKEN",
      "SHIPWRIGHT_TASK_STORE_TOKEN",
    ]);
  });

  it("picks only allowlisted, non-empty values", () => {
    expect(
      pickBrokerRuntimeEnv({
        SHIPWRIGHT_TASK_STORE_TOKEN: "ts-1",
        SHIPWRIGHT_CHAT_SERVICE_TOKEN: "",
        SHIPWRIGHT_AGENT_API_KEY: "agent-key",
        PATH: "/usr/bin",
      }),
    ).toEqual({ SHIPWRIGHT_TASK_STORE_TOKEN: "ts-1" });
    expect(pickBrokerRuntimeEnv({})).toEqual({});
  });

  it("round-trips runtimeEnv through the handoff", () => {
    const withEnv = {
      ...base,
      runtimeEnv: { SHIPWRIGHT_CHAT_SERVICE_TOKEN: "chat-1" },
    };
    expect(parseBrokerHandoff(encodeBrokerHandoff(withEnv).trim())).toEqual(
      withEnv,
    );
  });

  it("never encodes or parses a name outside the allowlist", () => {
    const sneaky = {
      ...base,
      runtimeEnv: {
        SHIPWRIGHT_AGENT_API_KEY: "agent-key",
        SHIPWRIGHT_TASK_STORE_TOKEN: "ts-1",
      },
    };
    const line = encodeBrokerHandoff(sneaky).trim();
    expect(line).not.toContain("agent-key");
    const raw = JSON.stringify({ ...base, runtimeEnv: sneaky.runtimeEnv });
    expect(parseBrokerHandoff(raw).runtimeEnv).toEqual({
      SHIPWRIGHT_TASK_STORE_TOKEN: "ts-1",
    });
  });

  it("rejects a malformed runtimeEnv without echoing it", () => {
    const raw = JSON.stringify({ ...base, runtimeEnv: { A: 1 }, x: "s3cret" });
    expect(() => parseBrokerHandoff(raw)).toThrow(/runtimeEnv/);
    try {
      parseBrokerHandoff(raw);
    } catch (e) {
      expect(String(e)).not.toContain("s3cret");
    }
    expect(() =>
      parseBrokerHandoff(JSON.stringify({ ...base, runtimeEnv: [] })),
    ).toThrow(/runtimeEnv/);
  });
});
