/**
 * Real-kernel smoke: the broker child started by CredentialBrokerSupervisor
 * serves a `gh` route. The real `gh` wrapper, with only the broker URL in its
 * env, runs a command through it: a fake `gh` (found on the broker's PATH)
 * sees the injected token, the caller never holds one, a denied command is
 * refused before gh runs, and the credential is not in the broker's argv.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CredentialBrokerSupervisor } from "./credential-broker-supervisor.ts";

const KEY = "smoke-fake-runtime-key-62cd";
const SECRET = "smoke-fake-gh-secret-a41e";
const WRAPPER = join(import.meta.dir, "..", "scripts", "bin", "gh");

describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "credential broker gh route",
  () => {
    let admin: ReturnType<typeof Bun.serve>;
    let sup: CredentialBrokerSupervisor;
    let root: string;
    let log: string;

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), "gh-smoke-"));
      log = join(root, "calls.log");
      const bin = join(root, "bin");
      Bun.spawnSync(["mkdir", bin]);
      writeFileSync(
        join(bin, "gh"),
        `#!/usr/bin/env bash\necho "TOKEN=$GH_TOKEN ARGV=$*" >> "${log}"\necho "ok:$*"\n`,
      );
      chmodSync(join(bin, "gh"), 0o755);
      admin = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () =>
          Response.json({
            routes: [
              {
                id: "g1",
                name: "gh",
                kind: "gh",
                upstream: "https://github.com",
                policy: { methods: ["*"], paths: ["/acme/app"] },
                credential: { source: "literal", value: SECRET },
              },
            ],
          }),
      });
      sup = new CredentialBrokerSupervisor({
        apiUrl: `http://127.0.0.1:${admin.port}`,
        agentId: "smoke-gh-agent",
        apiKey: KEY,
        port: 0,
        workspaceDir: root,
        parentEnv: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          SHIPWRIGHT_AGENT_API_KEY: KEY,
        },
        log: () => {},
      });
      await sup.start();
    });

    afterAll(async () => {
      await sup.stop();
      admin.stop(true);
      rmSync(root, { recursive: true, force: true });
    });

    // Async spawn: the fake admin shares this process's event loop.
    async function gh(args: string[], cwd = root) {
      const proc = Bun.spawn([WRAPPER, ...args], {
        cwd,
        env: {
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
          SHIPWRIGHT_GH_BROKER_URL: `http://127.0.0.1:${sup.port}/gh`,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { status: await proc.exited, out, err };
    }

    test("a command runs with the injected token and no client token", async () => {
      const r = await gh(["pr", "view", "5", "-R", "acme/app"]);
      expect(r.status).toBe(0);
      expect(r.out).toBe("ok:pr view 5 -R acme/app\n");
      expect(readFileSync(log, "utf8")).toContain(`TOKEN=${SECRET} `);
      expect(r.out + r.err).not.toContain(SECRET);
    });

    test("a denied or out-of-scope command is refused before gh runs", async () => {
      const before = existsSync(log) ? readFileSync(log, "utf8") : "";
      for (const args of [
        ["auth", "token"],
        ["pr", "view", "5", "-R", "acme/other"],
      ]) {
        const r = await gh(args);
        expect(r.status).toBe(126);
        expect(r.err).toContain("denied");
      }
      expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe(before);
    });

    test("a cwd outside the agent workspace is refused before gh runs", async () => {
      const before = existsSync(log) ? readFileSync(log, "utf8") : "";
      const outside = mkdtempSync(join(tmpdir(), "gh-smoke-outside-"));
      try {
        const r = await gh(["pr", "view", "5", "-R", "acme/app"], outside);
        expect(r.status).toBe(126);
        expect(r.err).toContain("inside the agent workspace");
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
      expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe(before);
    });

    test("the credential is not in the broker's argv", () => {
      const cmdline = readFileSync(`/proc/${sup.pid}/cmdline`, "utf8");
      expect(cmdline).not.toContain(SECRET);
      expect(cmdline).not.toContain(KEY);
    });
  },
);
