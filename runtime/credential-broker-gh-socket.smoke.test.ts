/**
 * Real-kernel smoke: the broker child started by CredentialBrokerSupervisor
 * with a gh socket path serves the socket and holds the App token in memory
 * only. A same-uid process standing in for the model can connect to the
 * socket but cannot read the token: not from the broker's environ, fd or
 * mem (non-dumpable), not from its argv, not from a file next to the socket,
 * and not from what the socket answers or the broker logs.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialBrokerSupervisor } from "./credential-broker-supervisor.ts";

const KEY = "smoke-fake-runtime-key-3d90";
const APP_TOKEN = "smoke-fake-gh-socket-app-token-b812";

describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "credential broker gh socket isolation",
  () => {
    let admin: ReturnType<typeof Bun.serve>;
    let sup: CredentialBrokerSupervisor;
    let root: string;
    let sockPath: string;
    const logs: string[] = [];
    let childStderr = "";

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), "gh-socket-smoke-"));
      sockPath = join(root, "run", "gh.sock");
      admin = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => Response.json({ routes: [] }),
      });
      sup = new CredentialBrokerSupervisor({
        apiUrl: `http://127.0.0.1:${admin.port}`,
        agentId: "smoke-gh-socket-agent",
        apiKey: KEY,
        port: 0,
        ghSocketPath: sockPath,
        parentEnv: { ...process.env, SHIPWRIGHT_AGENT_API_KEY: KEY },
        log: (m) => logs.push(m),
        spawn: (cmd, env) => {
          const proc = Bun.spawn(cmd, {
            env,
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          });
          void (async () => {
            for await (const chunk of proc.stderr) {
              childStderr += new TextDecoder().decode(chunk);
            }
          })();
          return {
            pid: proc.pid,
            stdin: {
              write: (data) => {
                proc.stdin.write(data);
                void proc.stdin.flush();
              },
              end: () => void proc.stdin.end(),
            },
            stdout: proc.stdout,
            exited: proc.exited,
            kill: () => proc.kill(),
          };
        },
      });
      sup.setAppTokens({ defaultToken: APP_TOKEN });
      await sup.start();
      for (let i = 0; i < 100; i++) {
        try {
          if (statSync(sockPath).isSocket()) break;
        } catch {
          // Not bound yet.
        }
        await Bun.sleep(20);
      }
    });

    afterAll(async () => {
      await sup.stop();
      admin.stop(true);
      rmSync(root, { recursive: true, force: true });
    });

    test("the socket is private to this user and nothing else is next to it", () => {
      const st = statSync(sockPath);
      expect(st.isSocket()).toBe(true);
      expect(st.mode & 0o777).toBe(0o600);
      expect(statSync(join(root, "run")).mode & 0o777).toBe(0o700);
      expect(readdirSync(join(root, "run"))).toEqual(["gh.sock"]);
    });

    test("a same-uid child cannot read the token from the broker", () => {
      const pid = sup.pid as number;
      expect(pid).toBeGreaterThan(0);
      const probe = Bun.spawnSync([
        process.execPath,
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
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      expect(cmdline).not.toContain(APP_TOKEN);
      expect(cmdline).not.toContain(KEY);
    });

    test("a same-uid child using the socket gets no token back, and the broker logs none", async () => {
      // A non-API host that cannot resolve: forwarded without a credential,
      // and the upstream failure comes back as a generic 502.
      const probe = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
          const res = await fetch("http://broker-smoke.invalid/x", {
            unix: ${JSON.stringify(sockPath)},
            headers: { authorization: "token placeholder" },
          });
          console.log(res.status + " " + (await res.text()));
          `,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const out = await new Response(probe.stdout).text();
      expect(await probe.exited).toBe(0);
      expect(out).toStartWith("502 ");
      expect(out).not.toContain(APP_TOKEN);
      for (let i = 0; i < 50 && !childStderr.includes("gh-socket"); i++) {
        await Bun.sleep(20);
      }
      const audit = childStderr
        .split("\n")
        .filter((l) => l.includes("credential-broker.gh-socket"));
      expect(audit).toHaveLength(1);
      expect(JSON.parse(audit[0] as string)).toMatchObject({
        host: "broker-smoke.invalid",
        path: "/x",
        credentialed: false,
        decision: "error",
        status: 502,
      });
      const text = `${logs.join("\n")}\n${childStderr}`;
      expect(text).toContain("gh socket listening");
      expect(text).not.toContain(APP_TOKEN);
      expect(text).not.toContain(KEY);
    });
  },
);
