/**
 * Integration: real `git` clone, fetch and push through the broker's git
 * forwarder against a local bare-repo upstream (a tiny smart-HTTP server
 * spawning `git upload-pack/receive-pack --stateless-rpc`). The client's
 * github.com URL is rewritten onto the broker with the same
 * `url.<broker>/git/.insteadOf` config the runtime writes, and holds no
 * credential; the upstream sees HTTP Basic `x-access-token:<secret>`.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrokerRoute,
  createCredentialBrokerHandler,
} from "./credential-broker.ts";
import {
  applyGitBrokerRewrite,
  gitBasicAuth,
  gitInsteadOfKey,
} from "./credential-broker-git.ts";

const SECRET = "it-fake-git-secret-7c1d";

let root: string;
let upstream: ReturnType<typeof Bun.serve>;
let broker: ReturnType<typeof Bun.serve>;
let env: Record<string, string>;
const upstreamAuth: Array<string | null> = [];
const audit: Array<Record<string, unknown>> = [];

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
  root = mkdtempSync(join(tmpdir(), "git-forwarder-"));
  for (const name of ["app", "other", "ro"]) {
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
      upstreamAuth.push(req.headers.get("authorization"));
      if (req.headers.get("authorization") !== gitBasicAuth(SECRET)) {
        return new Response("no", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="x"' },
        });
      }
      const u = new URL(req.url);
      const m = u.pathname.match(
        /^\/acme\/([^/]+?)(?:\.git)?\/(info\/refs|git-(?:upload|receive)-pack)$/,
      );
      if (!m) return new Response("nf", { status: 404 });
      const dir = join(root, `${m[1]}.git`);
      if (m[2] === "info/refs") {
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
      const service = m[2] as string;
      let body = new Uint8Array(await req.arrayBuffer());
      if (req.headers.get("content-encoding") === "gzip") {
        body = Bun.gunzipSync(body);
      }
      const out = await runGit(
        ["git", service.replace("git-", ""), "--stateless-rpc", dir],
        body,
      );
      return new Response(out as unknown as BodyInit, {
        headers: { "content-type": `application/x-${service}-result` },
      });
    },
  });

  const route: BrokerRoute = {
    name: "git",
    kind: "git",
    upstream: `http://127.0.0.1:${upstream.port}`,
    policy: {
      methods: ["*"],
      paths: ["/acme/app"],
      // /acme/ro is a fetch-only (marketplace) repo.
      rules: [
        { method: "GET", path: "/acme/ro/git-upload-pack" },
        { method: "POST", path: "/acme/ro/git-upload-pack" },
      ],
    },
    credential: SECRET,
  };
  broker = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: createCredentialBrokerHandler({
      routes: () => [route],
      write: (line) => audit.push(JSON.parse(line)),
    }),
  });

  const home = join(root, "home");
  Bun.spawnSync(["mkdir", "-p", home]);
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
  // Exactly what the runtime asserts at sync time.
  applyGitBrokerRewrite({
    routeName: "git",
    port: broker.port as number,
    state: { applied: null },
    spawnSync: (cmd, args) => {
      const p = Bun.spawnSync([cmd, ...args], { env });
      return { status: p.exitCode };
    },
  });
});

afterAll(() => {
  broker?.stop(true);
  upstream?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("git smart-HTTP forwarder", () => {
  it("writes the insteadOf rewrite the client uses", async () => {
    const cfg = await git([
      "config",
      "--global",
      "--get",
      gitInsteadOfKey(broker.port as number, "git"),
    ]);
    expect(cfg.out.trim()).toBe("https://github.com/");
  });

  it("pushes, clones, fetches and force-pushes with the credential injected", async () => {
    const work = join(root, "work");
    Bun.spawnSync(["mkdir", "-p", work]);
    expect((await git(["init", "-b", "main"], work)).status).toBe(0);
    writeFileSync(join(work, "a.txt"), "one\n");
    // A large binary file exercises packfile bytes and chunked bodies.
    writeFileSync(
      join(work, "big.bin"),
      crypto.getRandomValues(new Uint8Array(3_000_000)),
    );
    await git(["add", "."], work);
    expect((await git(["commit", "-m", "one"], work)).status).toBe(0);
    await git(
      ["remote", "add", "origin", "https://github.com/acme/app.git"],
      work,
    );
    const push = await git(["push", "origin", "main"], work);
    expect(push.err).not.toContain("fatal");
    expect(push.status).toBe(0);

    const clone = join(root, "clone");
    const c = await git(["clone", "https://github.com/acme/app.git", clone]);
    expect(c.status).toBe(0);
    expect(Bun.file(join(clone, "a.txt")).size).toBeGreaterThan(0);
    expect((await git(["rev-parse", "HEAD"], clone)).out).toBe(
      (await git(["rev-parse", "HEAD"], work)).out,
    );

    writeFileSync(join(work, "a.txt"), "two\n");
    await git(["commit", "-am", "two"], work);
    expect((await git(["push", "origin", "main"], work)).status).toBe(0);
    expect((await git(["pull", "--ff-only"], clone)).status).toBe(0);
    expect((await git(["fetch", "origin"], clone)).status).toBe(0);
    expect((await git(["rev-parse", "HEAD"], clone)).out).toBe(
      (await git(["rev-parse", "HEAD"], work)).out,
    );

    // Force-push (history rewrite) and ref delete are allowed.
    await git(["commit", "--amend", "-m", "two amended"], work);
    expect(
      (await git(["push", "--force", "origin", "main"], work)).status,
    ).toBe(0);
    await git(["push", "origin", "main:scratch"], work);
    expect((await git(["push", "origin", ":scratch"], work)).status).toBe(0);

    // The upstream only ever saw the injected credential.
    expect(upstreamAuth.length).toBeGreaterThan(0);
    expect(upstreamAuth.every((a) => a === gitBasicAuth(SECRET))).toBe(true);
    expect(
      audit.some((l) => l.decision === "allowed" && l.method === "POST"),
    ).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(SECRET);
  });

  it("refuses a repo outside scope and audits the denial", async () => {
    const before = upstreamAuth.length;
    const r = await git([
      "clone",
      "https://github.com/acme/other.git",
      join(root, "nope"),
    ]);
    expect(r.status).not.toBe(0);
    expect(r.err).toContain("403");
    expect(upstreamAuth.length).toBe(before);
    const denied = audit.filter((l) => l.decision === "denied");
    expect(denied.length).toBeGreaterThan(0);
    expect(denied[0]).toMatchObject({
      route: "git",
      method: "GET",
      status: 403,
      path: "/acme/other.git/info/refs",
    });
  });

  it("lets a fetch-only repo be listed and cloned but denies a push", async () => {
    const ls = await git(["ls-remote", "https://github.com/acme/ro.git"]);
    expect(ls.status).toBe(0);
    expect(
      (
        await git([
          "clone",
          "https://github.com/acme/ro.git",
          join(root, "ro-clone"),
        ])
      ).status,
    ).toBe(0);

    const work = join(root, "ro-work");
    Bun.spawnSync(["mkdir", "-p", work]);
    await git(["init", "-b", "main"], work);
    writeFileSync(join(work, "x.txt"), "x\n");
    await git(["add", "."], work);
    await git(["commit", "-m", "x"], work);
    await git(
      ["remote", "add", "origin", "https://github.com/acme/ro.git"],
      work,
    );
    const push = await git(["push", "origin", "main"], work);
    expect(push.status).not.toBe(0);
    expect(push.err).toContain("403");
    const bare = Bun.spawnSync([
      "git",
      "-C",
      join(root, "ro.git"),
      "rev-parse",
      "--verify",
      "main",
    ]);
    expect(bare.exitCode).not.toBe(0);
  });
});
