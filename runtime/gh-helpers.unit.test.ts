/**
 * agent/src/runtime/gh-helpers.unit.test.ts
 *
 * Unit tests for getCurrentUser("acme") and ghGraphql() in gh-helpers.ts
 * (relocated from check-helpers.unit.test.ts, ARD-4.1).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setChildEnvGhRouting } from "@app-vitals/agent-lib/child-env";
import {
  GH_NO_TOKEN_MARKER,
  GhAuthError,
  GhNoTokenError,
  getCurrentUser,
  ghGraphql,
  ghJson,
  ghRun,
  githubOwnerOfSource,
  githubRepoSlugOfSource,
  ownerOfRepo,
} from "./gh-helpers.ts";

/**
 * Write a fake `gh` binary into dir that returns the given GraphQL viewer
 * response JSON. Returns the path to the fake binary.
 *
 * The fake binary is added to PATH by the test beforeEach/afterEach helpers.
 */
function writeFakeGhBinary(dir: string, viewerLogin: string): string {
  const binPath = join(dir, "gh");
  const response = JSON.stringify({ data: { viewer: { login: viewerLogin } } });
  // A minimal shell script that ignores all args and prints the baked response.
  writeFileSync(binPath, `#!/bin/sh\nprintf '%s\\n' '${response}'\n`);
  chmodSync(binPath, 0o755);
  return binPath;
}

/** Write a fake `gh` binary that always fails with a given exit code. */
function writeFailingGhBinary(
  dir: string,
  exitCode: number,
  stderr: string,
): string {
  const binPath = join(dir, "gh");
  writeFileSync(
    binPath,
    `#!/bin/sh\nprintf '%s\\n' '${stderr}' >&2\nexit ${exitCode}\n`,
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

describe("getCurrentUser", () => {
  let tmpDir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "get-current-user-test-"));
    savedPath = process.env.PATH;
  });

  afterEach(() => {
    if (savedPath !== undefined) {
      process.env.PATH = savedPath;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("returns login as-is for a regular PAT user", async () => {
    writeFakeGhBinary(tmpDir, "dmcaulay");
    process.env.PATH = `${tmpDir}:${savedPath}`;
    const result = await getCurrentUser("acme");
    expect(result).toBe("dmcaulay");
  });

  test("normalises [bot] suffix to app/ prefix for GitHub App identity", async () => {
    writeFakeGhBinary(tmpDir, "my-app[bot]");
    process.env.PATH = `${tmpDir}:${savedPath}`;
    const result = await getCurrentUser("acme");
    expect(result).toBe("app/my-app");
  });

  test("handles hyphenated app name in [bot] normalisation", async () => {
    writeFakeGhBinary(tmpDir, "example-repo-agent[bot]");
    process.env.PATH = `${tmpDir}:${savedPath}`;
    const result = await getCurrentUser("acme");
    expect(result).toBe("app/example-repo-agent");
  });

  test("throws when gh exits non-zero", async () => {
    writeFailingGhBinary(tmpDir, 1, "not authenticated");
    process.env.PATH = `${tmpDir}:${savedPath}`;
    await expect(getCurrentUser("acme")).rejects.toThrow(
      "gh api graphql failed",
    );
  });
});

describe("ghGraphql retry", () => {
  let tmpDir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gh-graphql-retry-test-"));
    savedPath = process.env.PATH;
    process.env.PATH = `${tmpDir}:${savedPath}`;
  });

  afterEach(() => {
    if (savedPath !== undefined) {
      process.env.PATH = savedPath;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Fake gh that fails `failures` times with `stderr`, then succeeds. Counts calls. */
  function writeFlakyGh(failures: number, stderr: string): string {
    const counter = join(tmpDir, "count");
    writeFileSync(counter, "0");
    writeFileSync(
      join(tmpDir, "gh"),
      `#!/bin/sh
n=$(cat "${counter}"); n=$((n+1)); echo $n > "${counter}"
if [ $n -le ${failures} ]; then printf '%s\\n' '${stderr}' >&2; exit 1; fi
printf '%s\\n' '{"ok":true}'
`,
    );
    chmodSync(join(tmpDir, "gh"), 0o755);
    return counter;
  }

  const calls = (counter: string) => Number(readFileSync(counter, "utf8"));

  test("retries a transient 504 and succeeds", async () => {
    const counter = writeFlakyGh(2, "gh: HTTP 504");
    const result = await ghGraphql<{ ok: boolean }>("query {}", "acme", {
      baseDelayMs: 1,
    });
    expect(result).toEqual({ ok: true });
    expect(calls(counter)).toBe(3);
  });

  test("throws the standard error after exhausting retries", async () => {
    const counter = writeFlakyGh(99, "gh: HTTP 504");
    await expect(
      ghGraphql("query {}", "acme", { baseDelayMs: 1 }),
    ).rejects.toThrow("gh api graphql failed (exit 1): gh: HTTP 504");
    expect(calls(counter)).toBe(3);
  });

  test("does not retry a non-transient failure", async () => {
    const counter = writeFlakyGh(99, "gh: HTTP 401 bad credentials");
    await expect(
      ghGraphql("query {}", "acme", { baseDelayMs: 1 }),
    ).rejects.toThrow("gh api graphql failed");
    expect(calls(counter)).toBe(1);
  });
});

describe("the broker's two 503 answers", () => {
  let tmpDir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gh-no-token-test-"));
    savedPath = process.env.PATH;
    process.env.PATH = `${tmpDir}:${savedPath}`;
  });

  afterEach(() => {
    if (savedPath !== undefined) process.env.PATH = savedPath;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Fake gh that always fails with `stderr`, counting its calls. */
  function writeCountingGh(stderr: string): () => number {
    const counter = join(tmpDir, "count");
    writeFileSync(
      join(tmpDir, "gh"),
      `#!/bin/sh\necho x >> "${counter}"\nprintf '%s\\n' '${stderr}' >&2\nexit 1\n`,
    );
    chmodSync(join(tmpDir, "gh"), 0o755);
    return () => readFileSync(counter, "utf8").split("\n").length - 1;
  }

  const NO_TOKEN = `gh: credential broker: no GitHub App token is held ${GH_NO_TOKEN_MARKER} (HTTP 503)`;
  const NO_CREDENTIAL =
    "gh: credential broker: no credential available for this request (HTTP 503)";

  const helpers = {
    ghJson: () => ghJson<unknown>(["api", "x"], "acme"),
    ghRun: () => ghRun(["api", "x"], "acme"),
    ghGraphql: () => ghGraphql("query {}", "acme", { baseDelayMs: 1 }),
  };

  for (const [name, call] of Object.entries(helpers)) {
    test(`${name} throws GhNoTokenError, without a retry, when no token is held`, async () => {
      const calls = writeCountingGh(NO_TOKEN);
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GhNoTokenError);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(GhAuthError);
      expect((err as Error).name).toBe("GhNoTokenError");
      expect((err as Error).message).toContain(NO_TOKEN);
      expect(calls()).toBe(1);
    });

    test(`${name} does not throw GhNoTokenError for the other broker 503`, async () => {
      writeCountingGh(NO_CREDENTIAL);
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(GhNoTokenError);
    });
  }

  test("ghGraphql still retries the other broker 503", async () => {
    const calls = writeCountingGh(NO_CREDENTIAL);
    await expect(helpers.ghGraphql()).rejects.toThrow("HTTP 503");
    expect(calls()).toBe(3);
  });
});

describe("gh helpers name their org in the placeholder token", () => {
  let tmpDir: string;
  let savedPath: string | undefined;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gh-graphql-owner-test-"));
    savedPath = process.env.PATH;
    for (const k of ["GH_TOKEN", "SHIPWRIGHT_GH_OWNER"]) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.PATH = `${tmpDir}:${savedPath}`;
    // gh is routed through the broker socket: the org rides in GH_TOKEN.
    setChildEnvGhRouting({ configDir: "/tmp/gh-config" });
    // Fake gh echoing the token it was spawned with.
    writeFileSync(
      join(tmpDir, "gh"),
      `#!/bin/sh\nprintf '{"token":"%s","owner":"%s"}\\n' "$GH_TOKEN" "$SHIPWRIGHT_GH_OWNER"\n`,
    );
    chmodSync(join(tmpDir, "gh"), 0o755);
  });

  afterEach(() => {
    setChildEnvGhRouting(null);
    if (savedPath !== undefined) process.env.PATH = savedPath;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("ghGraphql names the org and sets no owner hint", async () => {
    const result = await ghGraphql<{ token: string; owner: string }>(
      "query {}",
      "Acme",
    );
    expect(result.token).toBe("broker-managed:acme");
    expect(result.owner).toBe("");
  });

  test("ghJson names the org", async () => {
    const result = await ghJson<{ token: string }>(["api", "x"], "acme");
    expect(result.token).toBe("broker-managed:acme");
  });

  test("ghRun names the org", async () => {
    const out = join(tmpDir, "run-token");
    writeFileSync(
      join(tmpDir, "gh"),
      `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > "${out}"\n`,
    );
    chmodSync(join(tmpDir, "gh"), 0o755);
    await ghRun(["api", "x"], "acme");
    expect(readFileSync(out, "utf8")).toBe("broker-managed:acme");
  });

  test("getCurrentUser forwards its org to the gh env", async () => {
    writeFileSync(
      join(tmpDir, "gh"),
      `#!/bin/sh\nprintf '{"data":{"viewer":{"login":"%s"}}}\\n' "$GH_TOKEN"\n`,
    );
    chmodSync(join(tmpDir, "gh"), 0o755);
    expect(await getCurrentUser("acme")).toBe("broker-managed:acme");
  });

  test("does not mutate the parent process env", async () => {
    await ghGraphql("query {}", "acme");
    expect(process.env.GH_TOKEN).toBeUndefined();
  });

  test("owner is required at the type level", () => {
    const never = async () => {
      // @ts-expect-error owner is required
      await ghJson<unknown>(["api", "x"]);
      // @ts-expect-error owner is required
      await ghRun(["api", "x"]);
      // @ts-expect-error owner is required
      await ghGraphql("query {}");
      // @ts-expect-error owner is required
      await getCurrentUser();
    };
    expect(typeof never).toBe("function");
  });
});

describe("ownerOfRepo", () => {
  test("returns the org half of org/repo", () => {
    expect(ownerOfRepo("acme/widgets")).toBe("acme");
  });

  test("throws rather than guessing when there is no org", () => {
    expect(() => ownerOfRepo("widgets")).toThrow("Cannot derive GitHub owner");
  });
});

describe("githubOwnerOfSource", () => {
  test("owner/repo shorthand", () => {
    expect(githubOwnerOfSource("example-org/private-plugins")).toBe(
      "example-org",
    );
  });

  test("github https URLs, with or without .git or trailing slash", () => {
    for (const s of [
      "https://github.com/example-org/private-plugins",
      "https://github.com/example-org/private-plugins.git",
      "https://github.com/example-org/private-plugins/",
      "https://GitHub.com/example-org/private-plugins.git",
    ]) {
      expect(githubOwnerOfSource(s)).toBe("example-org");
    }
  });

  test("null for other hosts and unparseable sources", () => {
    for (const s of [
      "https://gitlab.com/example-org/private-plugins.git",
      "git@github.com:example-org/private-plugins.git",
      "https://github.com.evil.test/example-org/private-plugins",
      "plugins",
      "",
      "./local/path",
      "/abs/path/to/repo",
    ]) {
      expect(githubOwnerOfSource(s)).toBeNull();
    }
  });
});

describe("githubRepoSlugOfSource", () => {
  test("normalises to owner/repo preserving case", () => {
    expect(
      githubRepoSlugOfSource("https://github.com/Example-Org/Plugins.git"),
    ).toBe("Example-Org/Plugins");
    expect(githubRepoSlugOfSource("https://example.test/a/b")).toBeNull();
  });
});

describe("GhAuthError", () => {
  let tmpDir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gh-auth-error-test-"));
    savedPath = process.env.PATH;
    process.env.PATH = `${tmpDir}:${savedPath}`;
  });

  afterEach(() => {
    if (savedPath !== undefined) process.env.PATH = savedPath;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const calls: [string, () => Promise<unknown>][] = [
    ["ghGraphql", () => ghGraphql("query { x }", "acme", { baseDelayMs: 1 })],
    ["ghJson", () => ghJson(["pr", "list"], "acme")],
    ["ghRun", () => ghRun(["pr", "merge"], "acme")],
  ];

  for (const [name, call] of calls) {
    test(`${name} throws GhAuthError on Bad credentials`, async () => {
      writeFailingGhBinary(tmpDir, 1, "HTTP 401: Bad credentials");
      const err = (await call().catch((e) => e)) as Error;
      expect(err).toBeInstanceOf(GhAuthError);
      expect(err.message).toContain(
        "failed (exit 1): HTTP 401: Bad credentials",
      );
    });

    test(`${name} throws GhAuthError on bare HTTP 401`, async () => {
      writeFailingGhBinary(tmpDir, 1, "gh: HTTP 401");
      expect(await call().catch((e) => e)).toBeInstanceOf(GhAuthError);
    });

    test(`${name} keeps a plain Error for non-401 failures`, async () => {
      writeFailingGhBinary(tmpDir, 1, "net/http: TLS handshake timeout");
      const err = (await call().catch((e) => e)) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(GhAuthError);
    });
  }
});
