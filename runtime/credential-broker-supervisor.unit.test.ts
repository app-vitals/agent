import { describe, expect, it } from "bun:test";
import {
  encodeBrokerHandoff,
  encodeTokensCommand,
} from "./credential-broker-protocol.ts";
import {
  CredentialBrokerSupervisor,
  resolveCredentialBrokerPort,
} from "./credential-broker-supervisor.ts";
import type { HardenedChildProcess } from "./hardened-child-supervisor.ts";

const KEY = "unit-fake-runtime-key-b10c";
const tick = () => new Promise((r) => setTimeout(r, 5));

interface FakeChild extends HardenedChildProcess {
  written: string[];
  killed: boolean;
  say(event: object): void;
  exit(code: number): void;
}

function fakeChild(pid: number): FakeChild {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((r) => {
    resolveExit = r;
  });
  let done = false;
  const exit = (code: number) => {
    if (done) return;
    done = true;
    try {
      controller.close();
    } catch {}
    resolveExit(code);
  };
  const child: FakeChild = {
    pid,
    stdout,
    exited,
    written: [],
    killed: false,
    stdin: {
      write: (s: string) => {
        child.written.push(s);
        if (s === "refresh\n") child.say({ type: "refreshed" });
      },
      end: () => {},
    },
    kill: () => {
      child.killed = true;
      exit(137);
    },
    say: (event) =>
      controller.enqueue(
        new TextEncoder().encode(`${JSON.stringify(event)}\n`),
      ),
    exit,
  };
  return child;
}

function supervisor(
  opts: {
    shouldRun?: () => Promise<boolean>;
    lockedDown?: boolean;
    runtimeEnv?: Record<string, string | undefined>;
  } = {},
) {
  const children: FakeChild[] = [];
  const spawns: Array<{ cmd: string[]; env: Record<string, string> }> = [];
  const sup = new CredentialBrokerSupervisor({
    apiUrl: "http://admin.test",
    agentId: "a1",
    apiKey: KEY,
    port: 3462,
    shouldRun: opts.shouldRun,
    runtimeEnv: opts.runtimeEnv ?? {},
    parentEnv: { PATH: "/usr/bin", SHIPWRIGHT_AGENT_API_KEY: KEY },
    bunPath: "/usr/local/bin/bun",
    entryScript: "/app/runtime/credential-broker-main.ts",
    timeoutMs: 2_000,
    log: () => {},
    isLockedDown: () => opts.lockedDown ?? true,
    spawn: (cmd, env) => {
      spawns.push({ cmd, env });
      const child = fakeChild(2000 + children.length);
      children.push(child);
      return child;
    },
  });
  return { sup, children, spawns };
}

/** Drives child `i` through locked → ready once it has been spawned. */
async function bootChild(children: FakeChild[], i: number, port = 3462) {
  await tick();
  const child = children[i] as FakeChild;
  child.say({ type: "locked" });
  await tick();
  child.say({ type: "ready", port });
}

describe("CredentialBrokerSupervisor", () => {
  it("spawns the broker with no credential in argv or env and hands it over stdin", async () => {
    const h = supervisor();
    const started = h.sup.start();
    const child = h.children[0] as FakeChild;
    await tick();
    expect(child.written).toEqual([]);
    await bootChild(h.children, 0);
    await started;
    const { cmd, env } = h.spawns[0] as {
      cmd: string[];
      env: Record<string, string>;
    };
    expect(cmd).toEqual([
      "/usr/local/bin/bun",
      "/app/runtime/credential-broker-main.ts",
    ]);
    expect(env).toEqual({ PATH: "/usr/bin" });
    expect(child.written).toEqual([
      encodeBrokerHandoff({
        apiUrl: "http://admin.test",
        agentId: "a1",
        apiKey: KEY,
        port: 3462,
      }),
    ]);
    expect(h.sup.port).toBe(3462);
  });

  it("refuses to hand over the key to a child that is not locked down", async () => {
    const h = supervisor({ lockedDown: false });
    const started = h.sup.start().catch((e: Error) => e);
    const child = h.children[0] as FakeChild;
    await tick();
    child.say({ type: "locked" });
    expect(((await started) as Error).message).toMatch(
      /^credential-broker: .*not locked down/,
    );
    expect(child.written).toEqual([]);
    expect(child.killed).toBe(true);
  });

  it("stays inert on refresh while shouldRun is false", async () => {
    let run = false;
    const h = supervisor({ shouldRun: async () => run });
    await h.sup.refresh();
    await h.sup.refresh();
    expect(h.spawns).toHaveLength(0);
    expect(h.sup.port).toBeNull();

    run = true;
    const refreshed = h.sup.refresh();
    await bootChild(h.children, 0);
    await refreshed;
    expect(h.spawns).toHaveLength(1);
  });

  it("refreshes a running broker without asking shouldRun again", async () => {
    let asked = 0;
    const h = supervisor({
      shouldRun: async () => {
        asked++;
        return true;
      },
    });
    const first = h.sup.refresh();
    await bootChild(h.children, 0);
    await first;
    await h.sup.refresh();
    expect(asked).toBe(1);
    expect(
      (h.children[0] as FakeChild).written.filter((w) => w === "refresh\n"),
    ).toHaveLength(1);
  });

  it("restarts a broker that died on the next refresh", async () => {
    const h = supervisor({ shouldRun: async () => true });
    const first = h.sup.refresh();
    await bootChild(h.children, 0);
    await first;
    (h.children[0] as FakeChild).exit(1);
    await tick();
    expect(h.sup.port).toBeNull();
    const second = h.sup.refresh();
    await bootChild(h.children, 1, 3463);
    await second;
    expect(h.spawns).toHaveLength(2);
    expect(h.sup.port).toBe(3463);
  });

  it("does not start after stop", async () => {
    const h = supervisor({ shouldRun: async () => true });
    await h.sup.stop();
    await h.sup.refresh();
    expect(h.spawns).toHaveLength(0);
  });
});

describe("resolveCredentialBrokerPort", () => {
  it("defaults to 3462 and accepts a valid override", () => {
    expect(resolveCredentialBrokerPort(undefined)).toBe(3462);
    expect(resolveCredentialBrokerPort("")).toBe(3462);
    expect(resolveCredentialBrokerPort("4000")).toBe(4000);
  });

  it("falls back to the default for invalid values", () => {
    for (const v of ["abc", "-1", "0", "70000", "1.5"]) {
      expect(resolveCredentialBrokerPort(v)).toBe(3462);
    }
  });
});

describe("CredentialBrokerSupervisor app tokens", () => {
  const update = {
    defaultToken: "unit-default-tok",
    ownerTokens: { acme: "unit-acme-tok" },
  };

  it("sends a tokens line to a running broker, and none when not running", async () => {
    const h = supervisor();
    h.sup.setAppTokens(update);
    expect(h.children).toHaveLength(0);
    const started = h.sup.start();
    await bootChild(h.children, 0);
    await started;
    const child = h.children[0] as FakeChild;
    expect(child.written).toEqual([
      encodeBrokerHandoff({
        apiUrl: "http://admin.test",
        agentId: "a1",
        apiKey: KEY,
        port: 3462,
        appTokens: update as never,
      }),
    ]);
    h.sup.setAppTokens({ ownerTokens: { acme: "unit-newer-tok" } });
    expect(child.written.at(-1)).toBe(
      encodeTokensCommand({
        defaultToken: "unit-default-tok",
        ownerTokens: { acme: "unit-newer-tok" },
      }),
    );
  });
});

describe("CredentialBrokerSupervisor runtime env", () => {
  const runtimeEnv = {
    SHIPWRIGHT_TASK_STORE_TOKEN: "unit-ts-token",
    SHIPWRIGHT_CHAT_SERVICE_TOKEN: "unit-chat-token",
    SHIPWRIGHT_AGENT_API_KEY: "unit-agent-key",
  };

  it("hands only the allowlisted values over stdin, never argv or env", async () => {
    const h = supervisor({ runtimeEnv });
    const started = h.sup.start();
    await bootChild(h.children, 0);
    await started;
    const child = h.children[0] as FakeChild;
    expect(child.written).toEqual([
      encodeBrokerHandoff({
        apiUrl: "http://admin.test",
        agentId: "a1",
        apiKey: KEY,
        port: 3462,
        runtimeEnv: {
          SHIPWRIGHT_TASK_STORE_TOKEN: "unit-ts-token",
          SHIPWRIGHT_CHAT_SERVICE_TOKEN: "unit-chat-token",
        },
      }),
    ]);
    expect(child.written.join("")).not.toContain("unit-agent-key");
    const spawned = h.spawns[0] as { cmd: string[]; env: object };
    expect(JSON.stringify(spawned)).not.toContain("unit-ts-token");
  });

  it("hands the values to a restarted child again", async () => {
    const h = supervisor({ shouldRun: async () => true, runtimeEnv });
    const first = h.sup.refresh();
    await bootChild(h.children, 0);
    await first;
    (h.children[0] as FakeChild).exit(1);
    await tick();
    const second = h.sup.refresh();
    await bootChild(h.children, 1, 3463);
    await second;
    const handoff = JSON.parse((h.children[1] as FakeChild).written[0] ?? "{}");
    expect(handoff.runtimeEnv).toEqual({
      SHIPWRIGHT_TASK_STORE_TOKEN: "unit-ts-token",
      SHIPWRIGHT_CHAT_SERVICE_TOKEN: "unit-chat-token",
    });
  });
});
