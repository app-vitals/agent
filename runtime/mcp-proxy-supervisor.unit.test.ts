import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeHandoff } from "./mcp-proxy-protocol.ts";
import {
  buildProxyChildEnv,
  MCP_PROXY_ENTRY_NAME,
  McpProxySupervisor,
  type ProxyChildProcess,
  writeProxyMcpEntry,
} from "./mcp-proxy-supervisor.ts";

const KEY = "unit-fake-runtime-key-abc";

let dir: string;
beforeEach(() => {
  dir = join(
    tmpdir(),
    `mcp-sup-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const tick = () => new Promise((r) => setTimeout(r, 5));

// ─── writeProxyMcpEntry ───────────────────────────────────────────────────────

describe("writeProxyMcpEntry", () => {
  const URL_A = "http://127.0.0.1:4100/mcp";

  it("creates ~/.claude.json with exactly one entry, the proxy, and no secrets", () => {
    const p = join(dir, ".claude.json");
    expect(writeProxyMcpEntry(p, URL_A)).toBe(true);
    const json = readJson(p);
    expect(Object.keys(json.mcpServers)).toEqual([MCP_PROXY_ENTRY_NAME]);
    expect(json.mcpServers[MCP_PROXY_ENTRY_NAME]).toEqual({
      type: "http",
      url: URL_A,
    });
  });

  it("is idempotent and preserves the rest of Claude's state", () => {
    const p = join(dir, ".claude.json");
    writeFileSync(
      p,
      JSON.stringify({ numStartups: 3, projects: { "/w": { x: 1 } } }),
    );
    expect(writeProxyMcpEntry(p, URL_A)).toBe(true);
    expect(writeProxyMcpEntry(p, URL_A)).toBe(false);
    const json = readJson(p);
    expect(json.numStartups).toBe(3);
    expect(json.projects).toEqual({ "/w": { x: 1 } });
    expect(writeProxyMcpEntry(p, "http://127.0.0.1:4200/mcp")).toBe(true);
    expect(readJson(p).mcpServers.proxy.url).toBe("http://127.0.0.1:4200/mcp");
  });

  it("leaves other MCP entries alone (stripping them is a separate step)", () => {
    const p = join(dir, ".claude.json");
    writeFileSync(
      p,
      JSON.stringify({ mcpServers: { other: { type: "http", url: "x" } } }),
    );
    writeProxyMcpEntry(p, URL_A);
    expect(Object.keys(readJson(p).mcpServers).sort()).toEqual([
      "other",
      "proxy",
    ]);
  });

  it("writes through the ~/.claude.json symlink, keeping the link", () => {
    const target = join(dir, "agent-home", "claude.json");
    mkdirSync(join(dir, "agent-home"));
    const link = join(dir, ".claude.json");
    symlinkSync(target, link); // dangling until first write
    writeProxyMcpEntry(link, URL_A);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readJson(target).mcpServers.proxy.url).toBe(URL_A);

    writeProxyMcpEntry(link, "http://127.0.0.1:4300/mcp");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readJson(target).mcpServers.proxy.url).toBe(
      "http://127.0.0.1:4300/mcp",
    );
  });

  it("refuses to clobber a file it cannot parse", () => {
    const p = join(dir, ".claude.json");
    writeFileSync(p, "{broken");
    expect(() => writeProxyMcpEntry(p, URL_A)).toThrow(/not valid JSON/);
    expect(readFileSync(p, "utf8")).toBe("{broken");
  });
});

// ─── buildProxyChildEnv ───────────────────────────────────────────────────────

describe("buildProxyChildEnv", () => {
  it("passes only a small allowlist, never the runtime key or other secrets", () => {
    const env = buildProxyChildEnv({
      PATH: "/usr/bin",
      HOME: "/home/agent",
      SHIPWRIGHT_AGENT_API_KEY: KEY,
      ANTHROPIC_API_KEY: "x",
      GH_APP_PRIVATE_KEY: "y",
      SLACK_BOT_TOKEN: "z",
      UNSET: undefined,
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/agent" });
    expect(Object.values(env)).not.toContain(KEY);
  });
});

// ─── McpProxySupervisor ───────────────────────────────────────────────────────

interface FakeChild extends ProxyChildProcess {
  written: string[];
  ended: boolean;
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
    ended: false,
    killed: false,
    stdin: {
      write: (s: string) => {
        child.written.push(s);
        // Acknowledge refreshes like the real child.
        if (s === "refresh\n") child.say({ type: "refreshed" });
      },
      end: () => {
        child.ended = true;
      },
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
    lockedDown?: boolean;
    timeoutMs?: number;
    parentEnv?: Record<string, string>;
    slackBotToken?: () => string | undefined;
  } = {},
) {
  const children: FakeChild[] = [];
  const spawns: Array<{ cmd: string[]; env: Record<string, string> }> = [];
  const lockChecks: number[] = [];
  const logs: string[] = [];
  const claudeJsonPath = join(dir, ".claude.json");
  const sup = new McpProxySupervisor({
    apiUrl: "http://admin.test",
    agentId: "a1",
    apiKey: KEY,
    slackBotToken: opts.slackBotToken,
    claudeJsonPath,
    parentEnv: opts.parentEnv ?? {
      PATH: "/usr/bin",
      SHIPWRIGHT_AGENT_API_KEY: KEY,
    },
    bunPath: "/usr/local/bin/bun",
    entryScript: "/app/runtime/mcp-proxy-main.ts",
    timeoutMs: opts.timeoutMs ?? 2_000,
    log: (m) => logs.push(m),
    isLockedDown: (pid) => {
      lockChecks.push(pid);
      return opts.lockedDown ?? true;
    },
    spawn: (cmd, env) => {
      spawns.push({ cmd, env });
      const child = fakeChild(1000 + children.length);
      children.push(child);
      return child;
    },
  });
  return { sup, children, spawns, lockChecks, logs, claudeJsonPath };
}

/** Drives a fake child through locked → ready. */
async function bootChild(child: FakeChild, port = 4100) {
  await tick();
  child.say({ type: "locked" });
  await tick();
  child.say({ type: "ready", port });
}

describe("McpProxySupervisor.start", () => {
  it("spawns the proxy with no credential in argv or env", async () => {
    const h = supervisor();
    const started = h.sup.start();
    await bootChild(h.children[0] as FakeChild);
    await started;
    const { cmd, env } = h.spawns[0] as {
      cmd: string[];
      env: Record<string, string>;
    };
    expect(cmd).toEqual([
      "/usr/local/bin/bun",
      "/app/runtime/mcp-proxy-main.ts",
    ]);
    expect(cmd.join(" ")).not.toContain(KEY);
    expect(JSON.stringify(env)).not.toContain(KEY);
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("hands the credential over stdin only after the child is verified locked down", async () => {
    const h = supervisor();
    const started = h.sup.start();
    const child = h.children[0] as FakeChild;
    await tick();
    expect(child.written).toEqual([]); // nothing before "locked"
    child.say({ type: "locked" });
    await tick();
    expect(h.lockChecks).toEqual([child.pid]);
    expect(child.written).toEqual([
      encodeHandoff({
        apiUrl: "http://admin.test",
        agentId: "a1",
        apiKey: KEY,
      }),
    ]);
    child.say({ type: "ready", port: 4100 });
    await started;
    expect(h.sup.port).toBe(4100);
  });

  it("hands the Slack bot token over stdin only, never argv or env", async () => {
    const TOKEN = "xoxb-unit-fake-slack-token";
    const h = supervisor({
      slackBotToken: () => TOKEN,
      parentEnv: { PATH: "/usr/bin", SLACK_BOT_TOKEN: TOKEN },
    });
    const started = h.sup.start();
    const child = h.children[0] as FakeChild;
    await bootChild(child);
    await started;
    const { cmd, env } = h.spawns[0] as {
      cmd: string[];
      env: Record<string, string>;
    };
    expect(cmd.join(" ")).not.toContain(TOKEN);
    expect(JSON.stringify(env)).not.toContain(TOKEN);
    expect(child.written).toEqual([
      encodeHandoff({
        apiUrl: "http://admin.test",
        agentId: "a1",
        apiKey: KEY,
        slackBotToken: TOKEN,
      }),
    ]);
  });

  it("omits the Slack bot token from the handoff when the agent has none", async () => {
    const h = supervisor({ slackBotToken: () => "" });
    const started = h.sup.start();
    const child = h.children[0] as FakeChild;
    await bootChild(child);
    await started;
    expect(child.written[0]).not.toContain("slackBotToken");
  });

  it("registers the proxy in ~/.claude.json once ready", async () => {
    const h = supervisor();
    const started = h.sup.start();
    await bootChild(h.children[0] as FakeChild, 4555);
    await started;
    expect(readJson(h.claudeJsonPath).mcpServers).toEqual({
      proxy: { type: "http", url: "http://127.0.0.1:4555/mcp" },
    });
  });

  it("kills the child and never sends the credential when it is not locked down", async () => {
    const h = supervisor({ lockedDown: false });
    const started = h.sup.start().catch((e: Error) => e);
    const child = h.children[0] as FakeChild;
    await tick();
    child.say({ type: "locked" });
    const err = await started;
    expect((err as Error).message).toMatch(/not locked down/);
    expect(child.written).toEqual([]);
    expect(child.killed).toBe(true);
  });

  it("fails when the child exits before it is ready", async () => {
    const h = supervisor();
    const started = h.sup.start().catch((e: Error) => e);
    await tick();
    (h.children[0] as FakeChild).exit(78);
    expect(((await started) as Error).message).toMatch(/exited \(78\)/);
  });

  it("times out and kills a child that never becomes ready", async () => {
    const h = supervisor({ timeoutMs: 50 });
    const err = await h.sup.start().catch((e: Error) => e);
    expect((err as Error).message).toMatch(/timed out/);
    expect((h.children[0] as FakeChild).killed).toBe(true);
  });
});

describe("McpProxySupervisor.refresh", () => {
  it("asks the running child to refresh and waits for the acknowledgement", async () => {
    const h = supervisor();
    const started = h.sup.start();
    const child = h.children[0] as FakeChild;
    await bootChild(child);
    await started;
    await h.sup.refresh();
    await h.sup.refresh();
    expect(child.written.filter((w) => w === "refresh\n").length).toBe(2);
    expect(h.spawns.length).toBe(1);
  });

  it("restores the ~/.claude.json entry if something removed it", async () => {
    const h = supervisor();
    const started = h.sup.start();
    await bootChild(h.children[0] as FakeChild);
    await started;
    writeFileSync(h.claudeJsonPath, JSON.stringify({ mcpServers: {} }));
    await h.sup.refresh();
    expect(readJson(h.claudeJsonPath).mcpServers.proxy.url).toBe(
      "http://127.0.0.1:4100/mcp",
    );
  });

  it("restarts a child that died, and re-registers its new port", async () => {
    const h = supervisor();
    const started = h.sup.start();
    await bootChild(h.children[0] as FakeChild, 4100);
    await started;
    (h.children[0] as FakeChild).exit(1);
    await tick();

    const refreshed = h.sup.refresh();
    await bootChild(h.children[1] as FakeChild, 4200);
    await refreshed;
    expect(h.spawns.length).toBe(2);
    expect(h.sup.port).toBe(4200);
    expect(readJson(h.claudeJsonPath).mcpServers.proxy.url).toBe(
      "http://127.0.0.1:4200/mcp",
    );
  });

  it("starts the proxy when the first start had failed", async () => {
    const h = supervisor({ timeoutMs: 50 });
    await h.sup.start().catch(() => {});
    const refreshed = h.sup.refresh();
    await bootChild(h.children[1] as FakeChild);
    await refreshed;
    expect(h.sup.port).toBe(4100);
  });
});

describe("McpProxySupervisor.stop", () => {
  it("closes stdin and kills the child; a later refresh does not restart it", async () => {
    const h = supervisor();
    const started = h.sup.start();
    const child = h.children[0] as FakeChild;
    await bootChild(child);
    await started;
    await h.sup.stop();
    expect(child.ended).toBe(true);
    expect(child.killed).toBe(true);
    await h.sup.refresh();
    expect(h.spawns.length).toBe(1);
  });
});
