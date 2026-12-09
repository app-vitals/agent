/**
 * Smoke: a routed App agent holds no token file. The writer a routed agent
 * gets (createTokenWriter) publishes to the real broker child and leaves the
 * agent home empty, while a real `git ls-remote` through the broker
 * authenticates per owner. Earlier token files are removed on the first
 * routed write, and the tokens are not in the broker's argv.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitBasicAuth, gitInsteadOfKey } from "./credential-broker-git.ts";
import { CredentialBrokerSupervisor } from "./credential-broker-supervisor.ts";
import { createTokenWriter } from "./github-auth-deps.ts";

const KEY = "smoke-fake-runtime-key-44cd";
const TOKEN_ACME = "smoke-fake-acme-token-17";
const TOKEN_BETA = "smoke-fake-beta-token-28";

function allFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? allFiles(join(dir, e.name)) : [join(dir, e.name)],
  );
}

describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "routed agent GitHub App tokens",
  () => {
    let home: string;
    let admin: ReturnType<typeof Bun.serve>;
    let upstream: ReturnType<typeof Bun.serve>;
    let sup: CredentialBrokerSupervisor;
    const seenAuth: Array<string | null> = [];

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), "routed-home-"));
      upstream = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          seenAuth.push(req.headers.get("authorization"));
          return new Response("001e# service=git-upload-pack\n00000000", {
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
                policy: { methods: ["*"], paths: ["/acme/**", "/beta/**"] },
                credential: { source: "github-app", value: null },
              },
            ],
          }),
      });
      sup = new CredentialBrokerSupervisor({
        apiUrl: `http://127.0.0.1:${admin.port}`,
        agentId: "smoke-app-agent",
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
      rmSync(home, { recursive: true, force: true });
    });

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
      await new Response(proc.stderr).text();
      return proc.exited;
    }

    test("no token file exists and git authenticates per owner", async () => {
      // Files left from before the agent was routed.
      writeFileSync(join(home, "gh-token"), "stale");
      mkdirSync(join(home, "gh-token.d"));
      writeFileSync(join(home, "gh-token.d", "acme"), "stale");

      const write = createTokenWriter(home, {
        isRouted: () => true,
        publish: (input) => sup.setAppTokens(input),
      });
      write({
        defaultToken: TOKEN_ACME,
        ownerTokens: { acme: TOKEN_ACME, beta: TOKEN_BETA },
      });

      expect(existsSync(join(home, "gh-token"))).toBe(false);
      expect(existsSync(join(home, "gh-token.d"))).toBe(false);
      expect(allFiles(home)).toEqual([]);

      let status = 1;
      for (let i = 0; i < 100 && status !== 0; i++) {
        status = await lsRemote("acme/app.git");
        if (status !== 0) await Bun.sleep(20);
      }
      expect(status).toBe(0);
      expect(seenAuth.at(-1)).toBe(gitBasicAuth(TOKEN_ACME));
      expect(await lsRemote("beta/lib.git")).toBe(0);
      expect(seenAuth.at(-1)).toBe(gitBasicAuth(TOKEN_BETA));
      expect(allFiles(home)).toEqual([]);
    });

    test("tokens are not in the broker's argv", () => {
      const cmdline = readFileSync(`/proc/${sup.pid}/cmdline`, "utf8");
      expect(cmdline).not.toContain(TOKEN_ACME);
      expect(cmdline).not.toContain(TOKEN_BETA);
    });
  },
);
