/**
 * Real-kernel smoke: the proxy child started by McpProxySupervisor is
 * non-dumpable, so a same-uid process standing in for Claude cannot read its
 * /proc/<pid>/environ, fd or mem, and the runtime key appears in neither the
 * proxy's argv nor its env.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpProxySupervisor } from "./mcp-proxy-supervisor.ts";

const KEY = "smoke-fake-runtime-key-0d9e";

describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "MCP proxy child isolation",
  () => {
    const dir = join(tmpdir(), `mcp-proxy-smoke-${Date.now()}`);
    let admin: ReturnType<typeof Bun.serve>;
    let sup: McpProxySupervisor;
    const logs: string[] = [];

    beforeAll(async () => {
      mkdirSync(dir, { recursive: true });
      admin = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        // A backend that cannot connect: its failure reaches the runtime
        // log through the real piped stderr.
        fetch: () =>
          Response.json({
            servers: [
              {
                name: "dead-backend",
                transport: "http",
                url: "https://127.0.0.1:1/mcp",
                args: [],
                toolAllowlist: ["noop"],
                credentials: { Authorization: `Bearer ${KEY}` },
              },
            ],
          }),
      });
      sup = new McpProxySupervisor({
        apiUrl: `http://127.0.0.1:${admin.port}`,
        agentId: "smoke-agent",
        apiKey: KEY,
        claudeJsonPath: join(dir, ".claude.json"),
        // The runtime's own env holds the key; the child must not inherit it.
        parentEnv: { ...process.env, SHIPWRIGHT_AGENT_API_KEY: KEY },
        log: (m) => logs.push(m),
      });
      await sup.start();
    });

    afterAll(async () => {
      await sup.stop();
      admin.stop(true);
      rmSync(dir, { recursive: true, force: true });
    });

    test("a same-uid sibling (Claude) cannot read the proxy's environ, fd or mem", () => {
      const pid = sup.pid as number;
      expect(pid).toBeGreaterThan(0);
      const probe = Bun.spawnSync([
        "bun",
        "-e",
        `
        const fs = require("node:fs");
        const t = (f) => { try { f(); return "ok"; } catch (e) { return e.code; } };
        const p = ${pid};
        console.log(JSON.stringify({
          environ: t(() => fs.readFileSync("/proc/" + p + "/environ")),
          fd: t(() => fs.readdirSync("/proc/" + p + "/fd")),
          mem: t(() => fs.openSync("/proc/" + p + "/mem", "r")),
        }));
        `,
      ]);
      expect(JSON.parse(probe.stdout.toString().trim())).toEqual({
        environ: "EACCES",
        fd: "EACCES",
        mem: "EACCES",
      });
    });

    test("the child's operational stderr reaches the runtime log, key-free", async () => {
      const want = '[mcp-proxy] backend "dead-backend" failed to connect';
      const deadline = Date.now() + 5_000;
      while (!logs.includes(want) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(logs).toContain(want);
      expect(logs.join("\n")).not.toContain(KEY);
    });

    test("the runtime key is not in the proxy's argv", () => {
      const cmdline = readFileSync(`/proc/${sup.pid}/cmdline`, "utf8");
      expect(cmdline).toContain("mcp-proxy-main.ts");
      expect(cmdline).not.toContain(KEY);
    });

    test("~/.claude.json holds only the proxy entry, without the key", () => {
      const raw = readFileSync(join(dir, ".claude.json"), "utf8");
      expect(raw).not.toContain(KEY);
      expect(JSON.parse(raw).mcpServers).toEqual({
        proxy: { type: "http", url: `http://127.0.0.1:${sup.port}/mcp` },
      });
    });
  },
);
