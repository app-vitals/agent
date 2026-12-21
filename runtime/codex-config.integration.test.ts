/**
 * Integration: the runtime's McpProxySupervisor starts the real proxy child and
 * registers it in both Claude's ~/.claude.json and $CODEX_HOME/config.toml.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpProxySupervisor } from "./mcp-proxy-supervisor.ts";

const AGENT_ID = "codex-cfg-agent";
const KEY = "it-fake-runtime-key-c0de";

let dir: string;
let admin: ReturnType<typeof Bun.serve>;
let sup: McpProxySupervisor;
let codexConfigPath: string;
let claudeJsonPath: string;

beforeEach(() => {
  dir = join(
    tmpdir(),
    `codex-cfg-it-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(join(dir, "codex"), { recursive: true });
  codexConfigPath = join(dir, "codex", "config.toml");
  claudeJsonPath = join(dir, ".claude.json");
  admin = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ servers: [] }),
  });
  sup = new McpProxySupervisor({
    apiUrl: `http://127.0.0.1:${admin.port}`,
    agentId: AGENT_ID,
    apiKey: KEY,
    claudeJsonPath,
    codexConfigPath,
    log: () => {},
  });
});

afterEach(async () => {
  await sup.stop();
  admin.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const codexCfg = () =>
  Bun.TOML.parse(readFileSync(codexConfigPath, "utf8")) as Record<
    string,
    unknown
  >;

describe("McpProxySupervisor Codex registration", () => {
  it("points config.toml at the running proxy, next to the Claude entry", async () => {
    writeFileSync(codexConfigPath, 'model = "gpt-x"\n');
    await sup.start();
    const url = `http://127.0.0.1:${sup.port}/mcp`;
    const cfg = codexCfg();
    expect(cfg.mcp_servers).toEqual({ proxy: { url } });
    expect(cfg.model).toBe("gpt-x");
    expect(cfg.project_doc_max_bytes).toBe(65536);
    expect(JSON.parse(readFileSync(claudeJsonPath, "utf8")).mcpServers).toEqual(
      { proxy: { type: "http", url } },
    );
    expect(readFileSync(codexConfigPath, "utf8")).not.toContain(KEY);
  }, 30_000);

  it("is stable across refresh and rewritten when the proxy restarts on a new port", async () => {
    await sup.start();
    const first = readFileSync(codexConfigPath, "utf8");
    await sup.refresh();
    expect(readFileSync(codexConfigPath, "utf8")).toBe(first);

    const oldPid = sup.pid as number;
    process.kill(oldPid, "SIGKILL");
    const deadline = Date.now() + 5_000;
    while (sup.pid !== null && Date.now() < deadline) await Bun.sleep(25);
    await sup.refresh();
    expect(sup.pid).not.toBe(oldPid);
    expect(
      (codexCfg().mcp_servers as { proxy: { url: string } }).proxy.url,
    ).toBe(`http://127.0.0.1:${sup.port}/mcp`);
  }, 30_000);

  it("keeps the Claude registration working when config.toml is invalid", async () => {
    writeFileSync(codexConfigPath, "not = [valid");
    await sup.start();
    expect(readFileSync(codexConfigPath, "utf8")).toBe("not = [valid");
    expect(
      JSON.parse(readFileSync(claudeJsonPath, "utf8")).mcpServers.proxy.url,
    ).toBe(`http://127.0.0.1:${sup.port}/mcp`);
  }, 30_000);
});
