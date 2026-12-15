/**
 * Integration: `publicFetch` on a git route. Real `git` clone and push through
 * the broker against a local bare-repo upstream. A listed repo (`app`) needs
 * the injected credential; an unlisted one (`pub`) is served only to
 * anonymous requests and must be reached with no Authorization header.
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
} from "./credential-broker-git.ts";

const SECRET = "it-fake-public-fetch-secret-5e2a";

let root: string;
let upstream: ReturnType<typeof Bun.serve>;
let brokerOn: ReturnType<typeof Bun.serve>;
let brokerOff: ReturnType<typeof Bun.serve>;
let env: Record<string, string>;
const seen: Array<{ repo: string; auth: string | null }> = [];
const audit: Array<Record<string, unknown>> = [];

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

function brokerRoute(publicFetch: boolean): BrokerRoute {
  return {
    name: "git",
    kind: "git",
    upstream: `http://127.0.0.1:${upstream.port}`,
    policy: {
      methods: ["*"],
      paths: ["/acme/app"],
      ...(publicFetch ? { publicFetch: true } : {}),
    },
    credential: SECRET,
  };
}

function serveBroker(publicFetch: boolean) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: createCredentialBrokerHandler({
      routes: () => [brokerRoute(publicFetch)],
      write: (line) => audit.push(JSON.parse(line)),
    }),
  });
}

const rewriteState = { applied: null as string | null };

function point(port: number) {
  applyGitBrokerRewrite({
    routeName: "git",
    port,
    state: rewriteState,
    spawnSync: (cmd, args) => {
      const p = Bun.spawnSync([cmd, ...args], { env });
      return { status: p.exitCode };
    },
  });
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "git-public-fetch-"));
  for (const name of ["app", "pub"]) {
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
      const u = new URL(req.url);
      const m = u.pathname.match(
        /^\/acme\/([^/]+?)(?:\.git)?\/(info\/refs|git-(?:upload|receive)-pack)$/,
      );
      if (!m) return new Response("nf", { status: 404 });
      const repo = m[1] as string;
      const auth = req.headers.get("authorization");
      seen.push({ repo, auth });
      // app: credential required. pub: public, anonymous only.
      const ok = repo === "app" ? auth === gitBasicAuth(SECRET) : auth === null;
      if (!ok) {
        return new Response("no", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="x"' },
        });
      }
      const dir = join(root, `${repo}.git`);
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
  brokerOn = serveBroker(true);
  brokerOff = serveBroker(false);

  // Seed both bare repos directly (bypassing the broker).
  const seed = join(root, "seed");
  Bun.spawnSync(["mkdir", "-p", seed]);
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
  await git(["init", "-b", "main"], seed);
  writeFileSync(join(seed, "a.txt"), "one\n");
  await git(["add", "."], seed);
  await git(["commit", "-m", "one"], seed);
  for (const name of ["app", "pub"]) {
    await git(["push", join(root, `${name}.git`), "main"], seed);
  }
});

afterAll(() => {
  brokerOn?.stop(true);
  brokerOff?.stop(true);
  upstream?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("git route publicFetch", () => {
  it("clones an unlisted repo anonymously and refuses a push to it", async () => {
    point(brokerOn.port as number);
    seen.length = 0;
    audit.length = 0;
    const clone = join(root, "pub-clone");
    const c = await git(["clone", "https://github.com/acme/pub.git", clone]);
    expect(c.status).toBe(0);
    expect(Bun.file(join(clone, "a.txt")).size).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.repo === "pub" && s.auth === null)).toBe(true);
    expect(
      audit.some((l) => l.decision === "allowed" && l.anonymous === true),
    ).toBe(true);

    // A push is refused before it reaches the upstream.
    const before = seen.length;
    writeFileSync(join(clone, "b.txt"), "two\n");
    await git(["add", "."], clone);
    await git(["commit", "-m", "two"], clone);
    const push = await git(["push", "origin", "main"], clone);
    expect(push.status).not.toBe(0);
    expect(push.err).toContain("403");
    expect(seen.length).toBe(before);
    expect(JSON.stringify(audit)).not.toContain(SECRET);
  });

  it("drops a client-supplied Authorization on an anonymous fetch", async () => {
    point(brokerOn.port as number);
    seen.length = 0;
    const supplied = `Basic ${Buffer.from("me:client-token").toString("base64")}`;
    const r = await git([
      "-c",
      `http.extraHeader=Authorization: ${supplied}`,
      "ls-remote",
      "https://github.com/acme/pub.git",
    ]);
    expect(r.status).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.auth === null)).toBe(true);
  });

  it("still injects the credential for a listed repo", async () => {
    point(brokerOn.port as number);
    seen.length = 0;
    const r = await git([
      "clone",
      "https://github.com/acme/app.git",
      join(root, "app-clone"),
    ]);
    expect(r.status).toBe(0);
    expect(seen.every((s) => s.repo === "app")).toBe(true);
    expect(seen.every((s) => s.auth === gitBasicAuth(SECRET))).toBe(true);
  });

  it("refuses an unlisted repo when the flag is absent", async () => {
    point(brokerOff.port as number);
    seen.length = 0;
    const r = await git([
      "clone",
      "https://github.com/acme/pub.git",
      join(root, "pub-off"),
    ]);
    expect(r.status).not.toBe(0);
    expect(r.err).toContain("403");
    expect(seen.length).toBe(0);
  });
});
