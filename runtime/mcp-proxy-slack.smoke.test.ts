/**
 * Real-kernel smoke for the built-in Slack backend wired through the proxy's
 * registry: the backend child holds the bot token in its env under the
 * lockdown preload, so a same-uid sibling (Claude) cannot read its
 * /proc/<pid>/environ, and the token is in no process argv.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { McpProxy } from "./mcp-proxy.ts";
import {
  type ResolvedMcpServer,
  toBackendConfigs,
} from "./mcp-proxy-admin-registry.ts";
import { createBackendConnector } from "./mcp-proxy-connectors.ts";

const TOKEN = "xoxb-smoke-fake-slack-token-5c1d";

const ENTRY = {
  id: "s1",
  name: "slack",
  transport: "builtin",
  builtin: "slack",
  command: null,
  args: [],
  url: null,
  toolAllowlist: ["post_message", "read_thread"],
  credentials: {},
  settings: {
    allowChannels: [],
    denyChannels: [],
    allowBroadcast: false,
    rateLimitPerMin: null,
  },
} as unknown as ResolvedMcpServer;

function slackBackendPids(): number[] {
  const pids: number[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const cmdline = readFileSync(`/proc/${d}/cmdline`, "utf8");
      if (cmdline.includes("slack-mcp-server.ts")) pids.push(Number(d));
    } catch {
      // Process gone or unreadable.
    }
  }
  return pids;
}

function code(f: () => unknown): string {
  try {
    f();
    return "ok";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code ?? "error";
  }
}

describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "Slack backend isolation",
  () => {
    test("a same-uid sibling cannot read the Slack backend's environ; the token is in no argv", async () => {
      const proxy = new McpProxy({
        registry: {
          list: async () => toBackendConfigs([ENTRY], { slackBotToken: TOKEN }),
          onChange: () => () => {},
        },
        connector: createBackendConnector({ allowedHosts: [] }),
        audit: () => {},
      });
      await proxy.start();
      try {
        expect(proxy.listTools().map((t) => t.name)).toEqual([
          "slack__post_message",
          "slack__read_thread",
        ]);
        const pids = slackBackendPids();
        expect(pids.length).toBeGreaterThan(0);
        for (const pid of pids) {
          // A pid can be a transient pre-exec fork whose environ is still
          // readable; the real backend is locked down once it has answered.
          let result = code(() => readFileSync(`/proc/${pid}/environ`));
          for (let i = 0; i < 20 && result === "ok"; i++) {
            await Bun.sleep(100);
            result = code(() => readFileSync(`/proc/${pid}/environ`));
          }
          expect(result).toBe("EACCES");
          expect(readFileSync(`/proc/${pid}/cmdline`, "utf8")).not.toContain(
            TOKEN,
          );
        }
      } finally {
        await proxy.close();
      }
    });
  },
);
