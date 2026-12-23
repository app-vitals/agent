/**
 * Real-kernel smoke: the broker child started by CredentialBrokerSupervisor
 * is non-dumpable, so a same-uid process standing in for Claude cannot read
 * its /proc/<pid>/environ, fd or mem; neither the runtime key nor a route
 * credential is in the broker's argv or env, nor in what it logs.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CredentialBrokerSupervisor } from "./credential-broker-supervisor.ts";

const KEY = "smoke-fake-runtime-key-8e21";
const SECRET = "smoke-fake-route-secret-5a90";
const RUNTIME_TS_TOKEN = "smoke-fake-task-store-token-6b11";
const RUNTIME_CHAT_TOKEN = "smoke-fake-chat-token-7c22";

describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "credential broker child isolation",
  () => {
    let admin: ReturnType<typeof Bun.serve>;
    let sup: CredentialBrokerSupervisor;
    const logs: string[] = [];
    let childStderr = "";

    beforeAll(async () => {
      admin = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () =>
          Response.json({
            routes: [
              {
                id: "r1",
                name: "tasks",
                kind: "http",
                upstream: "http://127.0.0.1:9/",
                policy: { methods: ["GET"], paths: ["/**"] },
                credential: { source: "literal", value: SECRET },
              },
            ],
          }),
      });
      sup = new CredentialBrokerSupervisor({
        apiUrl: `http://127.0.0.1:${admin.port}`,
        agentId: "smoke-agent",
        apiKey: KEY,
        port: 0,
        runtimeEnv: {
          SHIPWRIGHT_TASK_STORE_TOKEN: RUNTIME_TS_TOKEN,
          SHIPWRIGHT_CHAT_SERVICE_TOKEN: RUNTIME_CHAT_TOKEN,
        },
        // The runtime's own env holds the key; the child must not inherit it.
        parentEnv: {
          ...process.env,
          SHIPWRIGHT_AGENT_API_KEY: KEY,
          TASKS_TOKEN: SECRET,
        },
        log: (m) => logs.push(m),
        // As the default spawn, but capturing the child's stderr (its logs
        // and audit lines) instead of inheriting it.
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
      await sup.start();
    });

    afterAll(async () => {
      await sup.stop();
      admin.stop(true);
    });

    test("a same-uid sibling (Claude) cannot read the broker's environ, fd or mem", () => {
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

    test("neither the key nor the credential is in the broker's argv", () => {
      const cmdline = readFileSync(`/proc/${sup.pid}/cmdline`, "utf8");
      expect(cmdline).toContain("credential-broker-main.ts");
      expect(cmdline).not.toContain(KEY);
      expect(cmdline).not.toContain(SECRET);
    });

    test("the runtime-supplied tokens are not readable by a same-uid child", async () => {
      const pid = sup.pid as number;
      const probe = Bun.spawnSync([
        "bun",
        "-e",
        `
        const fs = require("node:fs");
        const t = (f) => { try { f(); return "ok"; } catch (e) { return e.code; } };
        console.log(JSON.stringify({
          environ: t(() => fs.readFileSync("/proc/${pid}/environ")),
          mem: t(() => fs.openSync("/proc/${pid}/mem", "r")),
        }));
        `,
      ]);
      expect(JSON.parse(probe.stdout.toString().trim())).toEqual({
        environ: "EACCES",
        mem: "EACCES",
      });
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const text = `${logs.join("\n")}\n${childStderr}\n${cmdline}`;
      for (const v of [RUNTIME_TS_TOKEN, RUNTIME_CHAT_TOKEN]) {
        expect(text).not.toContain(v);
      }
    });

    test("no log or audit line holds the key or the credential", async () => {
      // An upstream failure goes through the error path too.
      const res = await fetch(`http://127.0.0.1:${sup.port}/tasks/x`);
      expect(res.status).toBe(502);
      expect(await res.text()).not.toContain(SECRET);
      for (let i = 0; i < 50 && !childStderr.includes("\n"); i++) {
        await Bun.sleep(20);
      }
      const audit = childStderr
        .split("\n")
        .filter((l) => l.includes("credential-broker.request"));
      expect(audit).toHaveLength(1);
      expect(JSON.parse(audit[0] as string)).toMatchObject({
        route: "tasks",
        path: "/x",
        decision: "error",
        status: 502,
      });
      const text = `${logs.join("\n")}\n${childStderr}`;
      expect(text).toContain("[credential-broker] broker started");
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(SECRET);
    });
  },
);
