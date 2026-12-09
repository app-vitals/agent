/**
 * Integration: the generated `git` route (CREDENTIAL-HIDING-10.4) drives a real
 * `git` clone and push through the broker's git forwarder for two owners. The
 * route policy comes from `generateGitCredentialRoute` over a made-up repo
 * list; the upstream is a local bare-repo smart-HTTP server that requires the
 * injected credential. Repos outside the list are refused.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateGitCredentialRoute } from "@app-vitals/agent-admin/default-credential-routes";
import {
  type BrokerRoute,
  createCredentialBrokerHandler,
} from "./credential-broker.ts";
import {
  applyGitBrokerRewrite,
  gitBasicAuth,
} from "./credential-broker-git.ts";

const SECRET = "it-fake-generated-git-secret-3a9e";
const REPOS = ["Acme/app", "globex/tools"];

let root: string;
let upstream: ReturnType<typeof Bun.serve>;
let broker: ReturnType<typeof Bun.serve>;
let env: Record<string, string>;

/** Async: the servers run in this process, so a blocking spawn would deadlock. */
async function git(args: string[], cwd?: string) {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { status: await proc.exited, out, err };
}

async function runGit(
  cmd: string[],
  body: Uint8Array | null,
): Promise<Uint8Array> {
  const proc = Bun.spawn(cmd, {
    stdin: body ?? "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
  await proc.exited;
  return out;
}

function pkt(s: string): string {
  return (s.length + 4).toString(16).padStart(4, "0") + s;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "git-generated-"));
  for (const name of ["acme-app", "globex-tools", "acme-other"]) {
    Bun.spawnSync([
      "git",
      "init",
      "--bare",
      "-b",
      "main",
      join(root, `${name}.git`),
    ]);
  }
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get("authorization") !== gitBasicAuth(SECRET)) {
        return new Response("no", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="x"' },
        });
      }
      const u = new URL(req.url);
      const m = u.pathname.match(
        /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-(?:upload|receive)-pack)$/,
      );
      if (!m) return new Response("nf", { status: 404 });
      const dir = join(root, `${m[1]}-${m[2]}.git`);
      if (m[3] === "info/refs") {
        const service = u.searchParams.get("service") ?? "";
        const refs = await runGit(
          [
            "git",
            service.replace("git-", ""),
            "--stateless-rpc",
            "--advertise-refs",
            dir,
          ],
          null,
        );
        const head = new TextEncoder().encode(
          `${pkt(`# service=${service}\n`)}0000`,
        );
        return new Response(
          Buffer.concat([head, refs]) as unknown as BodyInit,
          {
            headers: {
              "content-type": `application/x-${service}-advertisement`,
            },
          },
        );
      }
      const service = m[3] as string;
      let body = new Uint8Array(await req.arrayBuffer());
      if (req.headers.get("content-encoding") === "gzip")
        body = Bun.gunzipSync(body);
      const out = await runGit(
        ["git", service.replace("git-", ""), "--stateless-rpc", dir],
        body,
      );
      return new Response(out as unknown as BodyInit, {
        headers: { "content-type": `application/x-${service}-result` },
      });
    },
  });

  const generated = generateGitCredentialRoute({
    repos: REPOS,
    hasGitHubApp: false,
  });
  if (!generated) throw new Error("expected a generated git route");
  const route: BrokerRoute = {
    name: generated.name,
    kind: "git",
    // The generated upstream is github.com; the test points it at the local server.
    upstream: `http://127.0.0.1:${upstream.port}`,
    policy: generated.policy,
    credential: SECRET,
  };
  broker = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: createCredentialBrokerHandler({
      routes: () => [route],
      write: () => {},
    }),
  });

  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const globalConfig = join(home, "gitconfig");
  writeFileSync(
    globalConfig,
    "[user]\n\tname = T\n\temail = t@example.test\n[init]\n\tdefaultBranch = main\n",
  );
  env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
  };
  applyGitBrokerRewrite({
    routeName: "git",
    port: broker.port as number,
    state: { applied: null },
    spawnSync: (cmd, args) => ({
      status: Bun.spawnSync([cmd, ...args], { env }).exitCode,
    }),
  });
});

afterAll(() => {
  broker?.stop(true);
  upstream?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("generated git route through the forwarder", () => {
  it("pushes and clones for both owners in the repo list", async () => {
    for (const [owner, repo] of [
      ["acme", "app"],
      ["globex", "tools"],
    ] as const) {
      const work = join(root, `work-${owner}`);
      mkdirSync(work, { recursive: true });
      expect((await git(["init", "-b", "main"], work)).status).toBe(0);
      writeFileSync(join(work, "a.txt"), `${owner}\n`);
      await git(["add", "."], work);
      expect((await git(["commit", "-m", "one"], work)).status).toBe(0);
      await git(
        ["remote", "add", "origin", `https://github.com/${owner}/${repo}.git`],
        work,
      );
      const push = await git(["push", "origin", "main"], work);
      expect(push.err).not.toContain("fatal");
      expect(push.status).toBe(0);
      const clone = join(root, `clone-${owner}`);
      expect(
        (await git(["clone", `https://github.com/${owner}/${repo}.git`, clone]))
          .status,
      ).toBe(0);
      expect(await Bun.file(join(clone, "a.txt")).text()).toBe(`${owner}\n`);
    }
  });

  it("refuses a repo outside the list, even under a listed owner", async () => {
    const r = await git([
      "clone",
      "https://github.com/acme/other.git",
      join(root, "nope"),
    ]);
    expect(r.status).not.toBe(0);
    expect(r.err).toContain("403");
  });
});
