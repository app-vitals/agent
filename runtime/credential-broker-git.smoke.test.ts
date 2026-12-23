/**
 * Real-kernel smoke: the broker child started by CredentialBrokerSupervisor
 * serves a `git` route. A real `git ls-remote` of a github.com URL rewritten
 * onto the broker (the runtime's insteadOf config) reaches the upstream with
 * the injected credential; a client-side environment without any token works;
 * an out-of-scope repo is refused; the credential is not in the broker's argv.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gitBasicAuth, gitInsteadOfKey } from "./credential-broker-git.ts";
import { CredentialBrokerSupervisor } from "./credential-broker-supervisor.ts";

const KEY = "smoke-fake-runtime-key-31aa";
const SECRET = "smoke-fake-git-secret-90be";

describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "credential broker git route",
  () => {
    let admin: ReturnType<typeof Bun.serve>;
    let upstream: ReturnType<typeof Bun.serve>;
    let sup: CredentialBrokerSupervisor;
    const seenAuth: Array<string | null> = [];

    beforeAll(async () => {
      upstream = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          seenAuth.push(req.headers.get("authorization"));
          // An empty repo advertisement is enough for ls-remote.
          const head = "001e# service=git-upload-pack\n0000";
          return new Response(`${head}0000`, {
            headers: {
              "content-type": "application/x-git-upload-pack-advertisement",
            },
          });
        },
      });
      admin = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () =>
          Response.json({
            routes: [
              {
                id: "g1",
                name: "git",
                kind: "git",
                upstream: `http://127.0.0.1:${upstream.port}`,
                policy: { methods: ["*"], paths: ["/acme/app"] },
                credential: { source: "literal", value: SECRET },
              },
            ],
          }),
      });
      sup = new CredentialBrokerSupervisor({
        apiUrl: `http://127.0.0.1:${admin.port}`,
        agentId: "smoke-git-agent",
        apiKey: KEY,
        port: 0,
        parentEnv: { ...process.env, SHIPWRIGHT_AGENT_API_KEY: KEY },
        log: () => {},
      });
      await sup.start();
    });

    afterAll(async () => {
      await sup.stop();
      admin.stop(true);
      upstream.stop(true);
    });

    // Async spawn: the fake servers share this process's event loop.
    async function lsRemote(repo: string) {
      const proc = Bun.spawn(
        [
          "git",
          "-c",
          `${gitInsteadOfKey(sup.port as number, "git")}=https://github.com/`,
          "ls-remote",
          `https://github.com/${repo}`,
        ],
        {
          env: {
            PATH: process.env.PATH ?? "",
            HOME: "/nonexistent",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const err = await new Response(proc.stderr).text();
      return { status: await proc.exited, err };
    }

    test("git reaches the upstream with the injected credential and no client token", async () => {
      const r = await lsRemote("acme/app.git");
      expect(r.status).toBe(0);
      expect(seenAuth.at(-1)).toBe(gitBasicAuth(SECRET));
    });

    test("a repo outside scope is refused before the upstream", async () => {
      const before = seenAuth.length;
      const r = await lsRemote("acme/other.git");
      expect(r.status).not.toBe(0);
      expect(seenAuth.length).toBe(before);
    });

    test("the credential is not in the broker's argv", () => {
      const cmdline = readFileSync(`/proc/${sup.pid}/cmdline`, "utf8");
      expect(cmdline).not.toContain(SECRET);
      expect(cmdline).not.toContain(KEY);
    });
  },
);
