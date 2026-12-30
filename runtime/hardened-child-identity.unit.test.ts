/**
 * Unit: how the agent name and account reach a hardened child. They travel in
 * the handoff at each (re)start, and as an `identity` stdin line before each
 * refresh so a running child picks up a change.
 */

import { describe, expect, it } from "bun:test";
import type { AgentIdentity } from "@app-vitals/agent-lib/sentry";
import {
  encodeBrokerHandoff,
  parseBrokerHandoff,
} from "./credential-broker-protocol.ts";
import { runHardenedChild } from "./hardened-child.ts";
import {
  type HardenedChildProcess,
  HardenedChildSupervisor,
} from "./hardened-child-supervisor.ts";
import {
  encodeHandoff,
  encodeIdentityCommand,
  parseHandoff,
  parseIdentityCommand,
} from "./mcp-proxy-protocol.ts";

const enc = new TextEncoder();
const tick = () => new Promise((r) => setTimeout(r, 20));
const base = { apiUrl: "http://a", agentId: "agent-1", apiKey: "k" };
const identity = { agentName: "Test Agent", accountId: "acct-1" };

describe("handoff", () => {
  it("round-trips the name and account in both handoffs", () => {
    expect(parseHandoff(encodeHandoff({ ...base, ...identity }))).toEqual({
      ...base,
      ...identity,
    });
    expect(
      parseBrokerHandoff(
        encodeBrokerHandoff({ ...base, port: 4000, ...identity }),
      ),
    ).toMatchObject(identity);
  });

  it("drops an unusable value instead of failing the start", () => {
    const line = JSON.stringify({ ...base, agentName: 5, accountId: "" });
    expect(parseHandoff(line)).toEqual(base);
    const broker = parseBrokerHandoff(
      JSON.stringify({ ...base, port: 4000, agentName: null }),
    );
    expect(broker).not.toHaveProperty("agentName");
    expect(broker).not.toHaveProperty("accountId");
  });
});

describe("identity command", () => {
  it("carries only the name and account", () => {
    const line = encodeIdentityCommand({
      ...identity,
      ownerEmail: "dev@example.com",
    } as AgentIdentity);
    expect(line).not.toContain("dev@example.com");
    expect(line).not.toContain("\n");
    expect(parseIdentityCommand(line)).toEqual(identity);
    expect(parseIdentityCommand(encodeIdentityCommand({}))).toEqual({});
  });

  it("is null for other or malformed lines", () => {
    expect(parseIdentityCommand("refresh")).toBeNull();
    expect(parseIdentityCommand("identity nope")).toBeNull();
    expect(parseIdentityCommand("identity null")).toBeNull();
  });

  it("is applied by the child loop and not passed to the service", async () => {
    const seen: AgentIdentity[] = [];
    const commands: string[] = [];
    const stdin = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          enc.encode(`handoff\n${encodeIdentityCommand(identity)}\nother\n`),
        );
        c.close();
      },
    });
    await runHardenedChild({
      harden: () => {},
      stdin,
      emit: () => {},
      parseHandoff: (line) => line,
      start: async () => ({
        port: 4000,
        refresh: async () => {},
        command: (line) => {
          commands.push(line);
        },
        close: async () => {},
      }),
      onIdentity: (value) => seen.push(value),
      label: "test-child",
    });
    expect(seen).toEqual([identity]);
    expect(commands).toEqual(["other"]);
  });
});

describe("HardenedChildSupervisor identity", () => {
  it("sends the current value before each refresh", async () => {
    let out!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start: (c) => (out = c) });
    const emit = (event: object) =>
      out.enqueue(enc.encode(`${JSON.stringify(event)}\n`));
    const writes: string[] = [];
    let resolveExit!: (n: number) => void;
    const child: HardenedChildProcess = {
      pid: 4243,
      stdin: {
        write: (data) => {
          writes.push(data);
          if (data === "refresh\n") emit({ type: "refreshed" });
        },
        end: () => {},
      },
      stdout,
      exited: new Promise<number>((r) => (resolveExit = r)),
      kill: () => resolveExit(137),
    };
    let current: AgentIdentity = identity;
    const sup = new HardenedChildSupervisor({
      label: "test-child",
      logSubject: "[test] child",
      entryScript: "/nonexistent.ts",
      handoff: () => "{}\n",
      identity: () => current,
      parentEnv: { PATH: "/usr/bin" },
      isLockedDown: () => true,
      timeoutMs: 2_000,
      log: () => {},
      spawn: () => child,
    });
    const started = sup.start();
    await tick();
    emit({ type: "locked" });
    await tick();
    emit({ type: "ready", port: 4101 });
    await started;

    current = { agentName: "Renamed" };
    await sup.refresh();
    expect(writes).toEqual([
      "{}\n",
      `${encodeIdentityCommand({ agentName: "Renamed" })}\n`,
      "refresh\n",
    ]);
    await sup.stop();
  });
});
