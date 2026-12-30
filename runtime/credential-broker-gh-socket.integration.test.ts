/**
 * Integration: the real `gh` (not the wrapper), configured with
 * `http_unix_socket` and a placeholder token, talks to the broker's gh socket
 * (serveGhSocket), which forwards to fake upstreams standing in for the
 * GitHub API and a log storage host. Asserts reads, a write with a stdin
 * body and a log redirect work; the credential reaches only the API upstream;
 * the client's placeholder never does; nothing gh prints holds the
 * credential; the socket and its directory are private to this user.
 * Skipped when not on Linux or when no real `gh` is installed.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { setChildEnvGhRouting } from "@app-vitals/agent-lib/child-env";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GhSocketServer,
  prepareGhSocketDir,
  serveGhSocket,
} from "./credential-broker-gh-socket.ts";
import { CREDENTIAL_REDACTED } from "./credential-broker-redact.ts";
import { GhNoTokenError, ghGraphql, ghJson, ghRun } from "./gh-helpers.ts";

const TOKEN = "it-fake-gh-socket-token-0c7e";
const PLACEHOLDER = "broker-managed";
const LOG_HOST = "logs.example.test";

const realGh = Bun.which("gh");

interface Seen {
  path: string;
  method: string;
  authorization: string | null;
  body: string;
}

describe.skipIf(process.platform !== "linux" || realGh === null)(
  "real gh through the broker gh socket",
  () => {
    let root: string;
    let sockPath: string;
    let configDir: string;
    let api: ReturnType<typeof Bun.serve>;
    let logs: ReturnType<typeof Bun.serve>;
    let socket: GhSocketServer;
    const apiSeen: Seen[] = [];
    const logSeen: Seen[] = [];
    const audit: Array<Record<string, unknown>> = [];

    const record = async (req: Request, into: Seen[]) => {
      into.push({
        path: new URL(req.url).pathname,
        method: req.method,
        authorization: req.headers.get("authorization"),
        body: await req.text(),
      });
    };

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "gh-socket-it-"));
      sockPath = join(root, "run", "gh.sock");
      configDir = join(root, "gh-config");
      mkdirSync(configDir);
      writeFileSync(
        join(configDir, "config.yml"),
        `http_unix_socket: ${sockPath}\n`,
      );
      api = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const path = new URL(req.url).pathname;
          await record(req, apiSeen);
          if (path === "/user") {
            // An upstream echoing the credential back: must be redacted.
            return Response.json(
              { login: "octo", echo: req.headers.get("authorization") },
              { headers: { "x-echo": req.headers.get("authorization") ?? "" } },
            );
          }
          if (path === "/graphql") {
            return Response.json({ data: { viewer: { login: "octo" } } });
          }
          if (path === "/repos/acme/app/issues/1/comments") {
            return Response.json({ id: 1, created: true }, { status: 201 });
          }
          if (path === "/repos/acme/app/actions/jobs/7/logs") {
            return new Response(null, {
              status: 302,
              headers: { location: `https://${LOG_HOST}/blob/7.txt?sig=abc` },
            });
          }
          return Response.json({ message: "Not Found" }, { status: 404 });
        },
      });
      logs = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          await record(req, logSeen);
          return new Response("2026-12-09 log line 1\n");
        },
      });
      socket = serveGhSocket({
        path: sockPath,
        credentials: {
          tokenFor: () => TOKEN,
          secrets: () => [TOKEN],
        },
        resolveUpstream: (host) =>
          host === LOG_HOST
            ? `http://127.0.0.1:${logs.port}`
            : `http://127.0.0.1:${api.port}`,
        write: (line) => audit.push(JSON.parse(line)),
      });
    });

    afterAll(async () => {
      await socket.stop();
      api.stop(true);
      logs.stop(true);
      rmSync(root, { recursive: true, force: true });
    });

    // Async spawn: the socket and fake upstreams share this event loop.
    async function gh(args: string[], stdin?: string) {
      const proc = Bun.spawn([realGh as string, ...args], {
        cwd: root,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: root,
          GH_CONFIG_DIR: configDir,
          GH_TOKEN: PLACEHOLDER,
          GH_NO_UPDATE_NOTIFIER: "1",
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
        },
        stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { status: await proc.exited, out, err };
    }

    it("a REST read gets the credential; the echoed credential is redacted", async () => {
      const r = await gh(["api", "user", "--include"]);
      expect(r.status).toBe(0);
      expect(r.out).toContain('"login":"octo"');
      expect(r.out).toContain(`token ${CREDENTIAL_REDACTED}`);
      expect(r.out + r.err).not.toContain(TOKEN);
      const seen = apiSeen.find((s) => s.path === "/user");
      expect(seen?.authorization).toBe(`token ${TOKEN}`);
    });

    it("a GraphQL read gets the credential", async () => {
      const r = await gh(["api", "graphql", "-f", "query={viewer{login}}"]);
      expect(r.status).toBe(0);
      expect(JSON.parse(r.out)).toEqual({
        data: { viewer: { login: "octo" } },
      });
      const seen = apiSeen.find((s) => s.path === "/graphql");
      expect(seen?.method).toBe("POST");
      expect(seen?.authorization).toBe(`token ${TOKEN}`);
      expect(seen?.body).toContain("viewer");
    });

    it("a write with its body on stdin is forwarded", async () => {
      const body = JSON.stringify({ body: "comment from stdin" });
      const r = await gh(
        [
          "api",
          "-X",
          "POST",
          "repos/acme/app/issues/1/comments",
          "--input",
          "-",
        ],
        body,
      );
      expect(r.status).toBe(0);
      expect(JSON.parse(r.out)).toEqual({ id: 1, created: true });
      const seen = apiSeen.find(
        (s) => s.path === "/repos/acme/app/issues/1/comments",
      );
      expect(seen?.method).toBe("POST");
      expect(JSON.parse(seen?.body ?? "")).toEqual({
        body: "comment from stdin",
      });
      expect(seen?.authorization).toBe(`token ${TOKEN}`);
    });

    it("a log redirect is followed by gh, and the log host gets no credential", async () => {
      const r = await gh(["api", "repos/acme/app/actions/jobs/7/logs"]);
      expect(r.status).toBe(0);
      expect(r.out).toBe("2026-12-09 log line 1\n");
      expect(
        apiSeen.find((s) => s.path === "/repos/acme/app/actions/jobs/7/logs")
          ?.authorization,
      ).toBe(`token ${TOKEN}`);
      expect(logSeen).toHaveLength(1);
      expect(logSeen[0]?.path).toBe("/blob/7.txt");
      expect(logSeen[0]?.authorization).toBeNull();
    });

    it("the placeholder never reaches an upstream", () => {
      for (const s of [...apiSeen, ...logSeen]) {
        expect(s.authorization ?? "").not.toContain(PLACEHOLDER);
      }
    });

    it("writes one audit line per request, without the credential or a query", () => {
      expect(audit.length).toBe(apiSeen.length + logSeen.length);
      const text = JSON.stringify(audit);
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain("sig=abc");
      expect(audit).toContainEqual(
        expect.objectContaining({
          host: LOG_HOST,
          path: "/blob/7.txt",
          credentialed: false,
          decision: "forwarded",
          status: 200,
        }),
      );
      expect(audit).toContainEqual(
        expect.objectContaining({
          host: "api.github.com",
          method: "POST",
          path: "/repos/acme/app/issues/1/comments",
          credentialed: true,
          decision: "allowed",
          status: 201,
        }),
      );
    });

    it("the socket is mode 0600 in a 0700 directory owned by this user", () => {
      const st = statSync(sockPath);
      expect(st.isSocket()).toBe(true);
      expect(st.mode & 0o777).toBe(0o600);
      expect(st.uid).toBe(process.getuid?.() as number);
      const dir = statSync(join(root, "run"));
      expect(dir.mode & 0o777).toBe(0o700);
    });
  },
);

describe.skipIf(process.platform !== "linux" || realGh === null)(
  "the gh helpers against a broker that cannot serve",
  () => {
    let root: string;
    let configDir: string;
    let socket: GhSocketServer;
    let api: ReturnType<typeof Bun.serve>;
    let token: string | null;
    const audit: Array<Record<string, unknown>> = [];

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "gh-socket-no-token-"));
      const path = join(root, "run", "gh.sock");
      configDir = join(root, "gh-config");
      mkdirSync(configDir);
      writeFileSync(
        join(configDir, "config.yml"),
        `http_unix_socket: ${path}\n`,
      );
      api = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () =>
          Response.json({ message: "Service Unavailable" }, { status: 503 }),
      });
      socket = serveGhSocket({
        path,
        credentials: {
          tokenFor: () => token,
          secrets: () => (token === null ? [] : [token]),
        },
        resolveUpstream: () => `http://127.0.0.1:${api.port}`,
        write: (line) => audit.push(JSON.parse(line)),
      });
      setChildEnvGhRouting({ configDir });
    });

    afterAll(async () => {
      setChildEnvGhRouting(null);
      await socket.stop();
      api.stop(true);
      rmSync(root, { recursive: true, force: true });
    });

    // `gh api` and a higher-level command print the broker's answer differently.
    const calls = {
      "ghJson, gh api": () => ghJson<unknown>(["api", "user"], "acme"),
      "ghJson, gh pr view": () =>
        ghJson<unknown>(
          ["pr", "view", "1", "-R", "acme/app", "--json", "number"],
          "acme",
        ),
      "ghRun, gh pr merge": () =>
        ghRun(["pr", "merge", "1", "-R", "acme/app", "--squash"], "acme"),
      ghGraphql: () =>
        ghGraphql("query { viewer { login } }", "acme", { baseDelayMs: 1 }),
    };

    for (const [name, call] of Object.entries(calls)) {
      it(`${name}: no token held is GhNoTokenError on the first try`, async () => {
        token = null;
        audit.length = 0;
        const err = await call().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(GhNoTokenError);
        // One gh run may send several requests; ghGraphql, the helper that
        // retries, sends one per run.
        expect(audit.length).toBeGreaterThan(0);
        for (const line of audit) {
          expect(line).toMatchObject({ decision: "unavailable" });
        }
        if (name === "ghGraphql") expect(audit).toHaveLength(1);
      });
    }

    it("a 503 from GitHub is retried and is not GhNoTokenError", async () => {
      token = TOKEN;
      audit.length = 0;
      const err = await calls.ghGraphql().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(GhNoTokenError);
      expect(audit).toHaveLength(3);
    });
  },
);

describe.skipIf(process.platform !== "linux")("gh socket placement", () => {
  it("refuses a directory with group or other access", () => {
    const root = mkdtempSync(join(tmpdir(), "gh-socket-dir-"));
    try {
      const open = join(root, "open");
      mkdirSync(open);
      chmodSync(open, 0o755);
      expect(() => prepareGhSocketDir(join(open, "gh.sock"))).toThrow(
        /no group or other access/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a relative path and a non-socket at the path", () => {
    const root = mkdtempSync(join(tmpdir(), "gh-socket-dir-"));
    try {
      expect(() => prepareGhSocketDir("run/gh.sock")).toThrow(/absolute/);
      const file = join(root, "gh.sock");
      writeFileSync(file, "x");
      expect(() => prepareGhSocketDir(file)).toThrow(/not our socket/);
      expect(existsSync(file)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("replaces a stale socket of ours and removes its own on stop", async () => {
    const root = mkdtempSync(join(tmpdir(), "gh-socket-dir-"));
    const path = join(root, "gh.sock");
    const credentials = { tokenFor: () => null, secrets: () => [] };
    try {
      // A crashed broker: the socket file stays behind.
      const crashed = Bun.spawnSync([
        process.execPath,
        "-e",
        `Bun.serve({ unix: ${JSON.stringify(path)}, fetch: () => new Response("") }); process.exit(0);`,
      ]);
      expect(crashed.exitCode).toBe(0);
      expect(statSync(path).isSocket()).toBe(true);
      const server = serveGhSocket({ path, credentials });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      await server.stop();
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
