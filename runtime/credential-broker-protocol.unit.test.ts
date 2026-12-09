import { describe, expect, it } from "bun:test";
import {
  encodeBrokerHandoff,
  parseBrokerHandoff,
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
