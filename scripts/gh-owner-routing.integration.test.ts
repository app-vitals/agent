// Integration tests for the owner-hint requirement in scripts/bin/gh. Real
// subprocesses: the wrapper's whole job is shell + process plumbing (PATH
// stripping, exec), so fixtures/mocks would miss the behavior under test. The
// only stub is the real `gh` (a recording script) and a `bun` shim used to
// prove the wrapper never spawns bun.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const GH_WRAPPER = join(import.meta.dir, "bin", "gh");
let root: string;
let home: string;
let stubDir: string;

function writeExec(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

/** App auth: default token plus per-owner files. PAT auth: default token only. */
function setTokens(owners: Record<string, string> | null): void {
  writeFileSync(join(home, "gh-token"), "default-token");
  if (owners === null) return;
  mkdirSync(join(home, "gh-token.d"));
  for (const [owner, token] of Object.entries(owners)) {
    writeFileSync(join(home, "gh-token.d", owner), token);
  }
}

function runGh(args: string[], ownerHint?: string, extraPath: string[] = []) {
  return spawnSync(GH_WRAPPER, args, {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: [...extraPath, stubDir, "/usr/bin", "/bin"].join(":"),
      GH_TOKEN_FILE: join(home, "gh-token"),
      ...(ownerHint === undefined ? {} : { SHIPWRIGHT_GH_OWNER: ownerHint }),
    },
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "owner-routing-"));
  home = join(root, "home");
  stubDir = join(root, "stub");
  mkdirSync(home);
  mkdirSync(stubDir);
  // Stub gh: records the token it was run with and its args.
  writeExec(
    join(stubDir, "gh"),
    '#!/usr/bin/env bash\necho "TOKEN=${GH_TOKEN:-} ARGS=$*"\n',
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("gh wrapper — owner hint", () => {
  test("unset hint under app auth exits non-zero with the teaching error and does not run gh", () => {
    setTokens({ acme: "acme-token" });
    const r = runGh(["pr", "list", "-R", "acme/x"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("SHIPWRIGHT_GH_OWNER");
    expect(r.stderr).toContain("each org has its own token");
    expect(r.stderr).toContain("SHIPWRIGHT_GH_OWNER=<org> gh");
    expect(r.stderr).toContain("shell state does not persist");
  });

  test("hint with a matching file uses that owner's token, regardless of -R", () => {
    setTokens({ acme: "acme-token", "other-org": "other-token" });
    expect(runGh(["pr", "list", "-R", "acme/x"], "other-org").stdout).toContain(
      "TOKEN=other-token ARGS=pr list -R acme/x",
    );
    expect(runGh(["pr", "list"], "ACME").stdout).toContain("TOKEN=acme-token");
  });

  test("hint with no token file fails naming the org and points at the Installations card", () => {
    setTokens({ acme: "acme-token" });
    const r = runGh(["pr", "list"], "stranger");
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("stranger");
    expect(r.stderr).toContain("installation is missing, broken or not in");
    expect(r.stderr).toContain("GitHub Installations card");
  });

  test("hint with no token file never falls back to the default token", () => {
    setTokens(null);
    const r = runGh(["pr", "list"], "acme");
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain("default-token");
  });

  test("PAT mode passes through with the hint ignored", () => {
    // No GH_TOKEN_FILE at all: the wrapper must not touch GH_TOKEN.
    const r = spawnSync(GH_WRAPPER, ["pr", "list"], {
      encoding: "utf8",
      env: {
        PATH: `${stubDir}:/usr/bin:/bin`,
        SHIPWRIGHT_GH_OWNER: "acme",
        GH_TOKEN: "pat-token",
      },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("TOKEN=pat-token");
    expect(r.stderr).toBe("");
  });

  test("spawns no bun process", () => {
    setTokens({ acme: "acme-token" });
    const marker = join(root, "bun-invoked");
    const shimDir = join(root, "shim");
    mkdirSync(shimDir);
    writeExec(join(shimDir, "bun"), `#!/usr/bin/env bash\ntouch ${marker}\n`);
    const r = runGh(["pr", "list", "-R", "acme/x"], "acme", [shimDir]);
    expect(r.stdout).toContain("TOKEN=acme-token");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("gh wrapper — brokered forwarding", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  const seen: Array<Record<string, unknown>> = [];

  afterEach(() => {
    server?.stop(true);
    server = undefined;
    seen.length = 0;
  });

  function frames(parts: Array<[number, string]>): Uint8Array {
    const chunks = parts.map(([id, text]) => {
      const payload = new TextEncoder().encode(text);
      const out = new Uint8Array(5 + payload.length);
      out[0] = id;
      new DataView(out.buffer).setUint32(1, payload.length, false);
      out.set(payload, 5);
      return out;
    });
    return Buffer.concat(chunks);
  }

  function serve(respond: (body: Record<string, unknown>) => Response): string {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        seen.push({ path: new URL(req.url).pathname, ...body });
        return respond(body);
      },
    });
    return `http://127.0.0.1:${server.port}/gh`;
  }

  async function runBrokered(
    url: string,
    args: string[],
    env: Record<string, string> = {},
  ) {
    const proc = Bun.spawn([GH_WRAPPER, ...args], {
      cwd: root,
      env: {
        PATH: [stubDir, dirname(process.execPath), "/usr/bin", "/bin"].join(
          ":",
        ),
        SHIPWRIGHT_GH_BROKER_URL: url,
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { status: await proc.exited, out, err };
  }

  test("forwards argv, cwd and the owner hint, and relays stdout, stderr and the exit code", async () => {
    const url = serve(
      () =>
        new Response(
          frames([
            [1, "to-stdout\n"],
            [2, "to-stderr\n"],
            [3, "4"],
          ]) as unknown as BodyInit,
        ),
    );
    const r = await runBrokered(url, ["pr", "view", "1", "-R", "acme/x"], {
      SHIPWRIGHT_GH_OWNER: "acme",
    });
    expect(r.out).toBe("to-stdout\n");
    expect(r.err).toBe("to-stderr\n");
    expect(r.status).toBe(4);
    expect(seen).toEqual([
      {
        path: "/gh/exec",
        argv: ["pr", "view", "1", "-R", "acme/x"],
        cwd: root,
        owner: "acme",
      },
    ]);
  });

  test("ignores token files and never runs the real gh", async () => {
    setTokens({ acme: "acme-token" });
    const url = serve(
      () => new Response(frames([[3, "0"]]) as unknown as BodyInit),
    );
    // No owner hint: the direct path would fail with the teaching error.
    const r = await runBrokered(url, ["pr", "list"], {
      GH_TOKEN_FILE: join(home, "gh-token"),
    });
    expect(r.status).toBe(0);
    expect(r.err).toBe("");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.owner).toBeUndefined();
  });

  test("a denial prints the broker's message and exits 126", async () => {
    const url = serve(() =>
      Response.json({ error: "gh broker: denied: nope" }, { status: 403 }),
    );
    const r = await runBrokered(url, ["auth", "token"]);
    expect(r.status).toBe(126);
    expect(r.out).toBe("");
    expect(r.err).toContain("gh broker: denied: nope");
  });

  test("a broker failure or a missing exit frame exits 125", async () => {
    const down = await runBrokered("http://127.0.0.1:1/gh", ["pr", "list"]);
    expect(down.status).toBe(125);
    const url = serve(
      () => new Response(frames([[1, "partial"]]) as unknown as BodyInit),
    );
    const cut = await runBrokered(url, ["pr", "list"]);
    expect(cut.status).toBe(125);
    expect(cut.err).toContain("without an exit code");
  });

  test("fails clearly when bun is not on PATH", () => {
    // Only the tools the wrapper itself needs, so no bun can be found.
    const toolDir = join(root, "tools");
    mkdirSync(toolDir);
    for (const tool of ["env", "bash", "dirname"]) {
      symlinkSync(Bun.which(tool) as string, join(toolDir, tool));
    }
    const r = spawnSync(GH_WRAPPER, ["pr", "list"], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: toolDir, SHIPWRIGHT_GH_BROKER_URL: "http://127.0.0.1:1/gh" },
    });
    expect(r.status).toBe(127);
    expect(r.stderr).toContain("bun is required");
  });
});

describe("gh wrapper — socket-routed repo inference", () => {
  const ENV = { GH_TOKEN: "broker-managed", GH_CONFIG_DIR: "/cfg" };

  /** A checkout whose remotes are `remotes`, with github.com rewritten to a loopback URL. */
  function checkout(remotes: Record<string, string>): string {
    const dir = join(root, "checkout");
    mkdirSync(dir);
    const git = (...args: string[]) =>
      spawnSync("git", args, {
        cwd: dir,
        env: { PATH: "/usr/bin:/bin", HOME: home },
      });
    git("init", "-q");
    for (const [name, url] of Object.entries(remotes)) {
      git("remote", "add", name, url);
    }
    git(
      "config",
      "url.http://127.0.0.1:1/git/.insteadOf",
      "https://github.com/",
    );
    return dir;
  }

  function run(cwd: string, env: Record<string, string>) {
    writeExec(
      join(stubDir, "gh"),
      '#!/usr/bin/env bash\necho "REPO=${GH_REPO:-} TOKEN=${GH_TOKEN:-}"\n',
    );
    return spawnSync(GH_WRAPPER, ["pr", "list"], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: [stubDir, "/usr/bin", "/bin"].join(":"),
        HOME: home,
        ...env,
      },
    });
  }

  test("takes the repo from the raw remote URL even when git rewrites it", () => {
    const dir = checkout({ origin: "https://github.com/acme/app.git" });
    expect(run(dir, ENV).stdout).toBe("REPO=acme/app TOKEN=broker-managed\n");
  });

  test("prefers upstream over origin and accepts an org-named placeholder", () => {
    const dir = checkout({
      origin: "git@github.com:fork/app.git",
      upstream: "https://github.com/acme/app",
    });
    const r = run(dir, { ...ENV, GH_TOKEN: "broker-managed:acme" });
    expect(r.stdout).toBe("REPO=acme/app TOKEN=broker-managed:acme\n");
  });

  test("keeps a caller's GH_REPO, and does nothing outside a routed checkout", () => {
    const dir = checkout({ origin: "https://github.com/acme/app.git" });
    expect(run(dir, { ...ENV, GH_REPO: "other/repo" }).stdout).toContain(
      "REPO=other/repo",
    );
    // Not routed: no placeholder token, no config dir.
    expect(run(dir, { GH_TOKEN: "real" }).stdout).toBe("REPO= TOKEN=real\n");
    // Routed but not in a repo, or no GitHub remote.
    expect(run(root, ENV).stdout).toBe("REPO= TOKEN=broker-managed\n");
    const other = join(root, "other");
    mkdirSync(other);
    spawnSync("git", ["init", "-q"], { cwd: other });
    spawnSync(
      "git",
      ["remote", "add", "origin", "https://example.com/a/b.git"],
      { cwd: other },
    );
    expect(run(other, ENV).stdout).toBe("REPO= TOKEN=broker-managed\n");
  });
});

describe("git credential helper — filtered plugin env", () => {
  test("returns the owner's token under the env pluginEnv produces", async () => {
    const { RUNTIME_ONLY_ENV_VARS } = await import(
      "@app-vitals/agent-lib/child-env"
    );
    const { pluginEnv } = await import("../runtime/setup.ts");
    setTokens({ acme: "acme-token" });
    const saved = { ...process.env };
    try {
      for (const k of RUNTIME_ONLY_ENV_VARS) process.env[k] = "leak";
      process.env.SHIPWRIGHT_AGENT_API_KEY = "leak";
      process.env.GH_TOKEN_FILE = join(home, "gh-token");
      const env = pluginEnv({ SHIPWRIGHT_GH_OWNER: "acme" });
      const r = spawnSync(
        join(import.meta.dir, "bin", "git-credential-shipwright.sh"),
        ["get"],
        {
          encoding: "utf8",
          input: "protocol=https\nhost=github.com\n\n",
          env: env as Record<string, string>,
        },
      );
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("password=acme-token");
    } finally {
      for (const k of Object.keys(process.env)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
