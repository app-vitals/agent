/**
 * Real-kernel smoke for the stdio lockdown launcher: a fixture backend is
 * spawned with a fake secret in its env under the `bun --preload` lockdown, and
 * this same-uid test process (a sibling) must get EACCES reading its
 * /proc/<pid>/environ. A control run without the preload shows it is readable.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpProxy } from "./mcp-proxy.ts";
import { createBackendConnector } from "./mcp-proxy-connectors.ts";

const SECRET = "smoke-fake-secret-9f8e7d";
const FIXTURES = join(import.meta.dir, "fixtures", "mcp-proxy");
const SERVER = join(FIXTURES, "stdio-server.ts");

function stdioConfig(name = "fixture") {
  return {
    name,
    enabled: true,
    allowedTools: ["pid", "leak"],
    settings: {
      transport: "stdio",
      script: SERVER,
      credentialEnv: { FIXTURE_SECRET: SECRET },
    },
  };
}

function code(f: () => unknown): string {
  try {
    f();
    return "ok";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code ?? "error";
  }
}

describe.skipIf(process.platform !== "linux")("stdio lockdown", () => {
  test("sibling cannot read the backend's environ; secrets are redacted", async () => {
    const client = await createBackendConnector({ allowedHosts: [] }).connect(
      stdioConfig(),
    );
    try {
      const pid = Number(
        ((await client.callTool("pid", {})).content[0] as { text: string })
          .text,
      );
      expect(pid).toBeGreaterThan(0);
      expect(code(() => readFileSync(`/proc/${pid}/environ`))).toBe("EACCES");

      // The backend does hold the secret; the proxy side never sees it.
      const leaked = await client.callTool("leak", { name: "FIXTURE_SECRET" });
      expect(JSON.stringify(leaked)).not.toContain(SECRET);
      expect(JSON.stringify(leaked)).toContain("[REDACTED]");
    } finally {
      await client.close();
    }
  });

  test("works end to end through McpProxy", async () => {
    const proxy = new McpProxy({
      registry: { list: async () => [stdioConfig()], onChange: () => () => {} },
      connector: createBackendConnector({ allowedHosts: [] }),
      audit: () => {},
    });
    await proxy.start();
    try {
      expect(proxy.listTools().map((t) => t.name)).toEqual([
        "fixture__pid",
        "fixture__leak",
      ]);
    } finally {
      await proxy.close();
    }
  });

  test("control: the same backend without the preload is readable", async () => {
    const child = Bun.spawn(["bun", SERVER], {
      env: { ...process.env, FIXTURE_SECRET: SECRET },
      stdin: "pipe",
      stdout: "ignore",
    });
    try {
      await Bun.sleep(300);
      expect(readFileSync(`/proc/${child.pid}/environ`, "utf8")).toContain(
        SECRET,
      );
    } finally {
      child.kill();
    }
  });

  test("fails clearly when the preload cannot lock down", async () => {
    const connector = createBackendConnector({
      allowedHosts: [],
      lockdownPreload: join(FIXTURES, "failing-preload.ts"),
    });
    const err = await connector.connect(stdioConfig()).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/lockdown preload failed/);
    expect((err as Error).message).not.toContain(SECRET);
  });

  test("fails clearly when the backend is not runnable under the preload", async () => {
    const connector = createBackendConnector({ allowedHosts: [] });
    const missing = await connector
      .connect({
        ...stdioConfig(),
        settings: {
          transport: "stdio",
          script: join(FIXTURES, "does-not-exist.ts"),
          credentialEnv: { FIXTURE_SECRET: SECRET },
        },
      })
      .catch((e: Error) => e);
    expect((missing as Error).message).toMatch(/not found/);

    const badBin = await createBackendConnector({
      allowedHosts: [],
      bunPath: "/bin/false",
    })
      .connect(stdioConfig())
      .catch((e: Error) => e);
    expect((badBin as Error).message).toMatch(/failed to start/);
    expect((badBin as Error).message).not.toContain(SECRET);
  });
});
