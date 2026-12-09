import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import { createCredentialBrokerHandler } from "./credential-broker.ts";
import {
  createWorkerSignedPushRunner,
  handleSignedPush,
  parseSignedPushRequest,
  SIGNED_PUSH_PATH,
  type SignedPushRunner,
} from "./credential-broker-signed-push.ts";

const good = { cwd: "/tmp/work", args: ["origin", "feat/x"], owner: "Acme" };

describe("parseSignedPushRequest", () => {
  test("accepts a valid request and lowercases the owner", () => {
    expect(parseSignedPushRequest({ ...good, maxBytes: 5 })).toEqual({
      cwd: "/tmp/work",
      args: ["origin", "feat/x"],
      owner: "acme",
      maxBytes: 5,
    });
  });

  test("owner is optional", () => {
    expect(parseSignedPushRequest({ cwd: "/w", args: [] })?.owner).toBeNull();
  });

  test.each([
    null,
    "x",
    { ...good, cwd: "relative" },
    { ...good, cwd: "/a\0b" },
    { ...good, args: "origin" },
    { ...good, args: [1] },
    { ...good, args: new Array(300).fill("a") },
    { ...good, owner: "../etc" },
    { ...good, owner: 5 },
    { ...good, maxBytes: -1 },
    { ...good, maxBytes: 1.5 },
  ])("rejects %p", (body) => {
    expect(parseSignedPushRequest(body)).toBeNull();
  });
});

function post(body: unknown, init: RequestInit = {}): Request {
  return new Request(`http://127.0.0.1:1${SIGNED_PUSH_PATH}`, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...init,
  });
}

function deps(run: SignedPushRunner, store = new AppTokenStore()) {
  return {
    appTokens: store,
    run,
    isRepo: async () => true,
    redact: (s: string) => s.split("tok-acme").join("[REDACTED]"),
  };
}

describe("handleSignedPush", () => {
  const store = () =>
    new AppTokenStore({
      ownerTokens: { acme: "tok-acme", other: "tok-other" },
    });

  test("runs the push with the owner's token and returns the message", async () => {
    const seen: unknown[] = [];
    const res = await handleSignedPush(
      post(good),
      deps(async (r) => {
        seen.push(r);
        return { message: "Pushed 1 signed commit(s)" };
      }, store()),
    );
    expect(await res.json()).toEqual({
      exitCode: 0,
      stdout: "Pushed 1 signed commit(s)\n",
      stderr: "",
    });
    expect(seen).toEqual([
      {
        ...good,
        owner: "acme",
        token: "tok-acme",
        routes: [],
        brokerOrigin: "http://127.0.0.1:1",
      },
    ]);
  });

  test("a refusal comes back verbatim on stderr with exit 1", async () => {
    const res = await handleSignedPush(
      post(good),
      deps(async () => {
        throw new Error("signed-push: refusing — tag pushes\nRetry: x");
      }, store()),
    );
    expect(await res.json()).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "signed-push: refusing — tag pushes\nRetry: x\n",
    });
  });

  test("the token never appears in output", async () => {
    const res = await handleSignedPush(
      post(good),
      deps(async () => {
        throw new Error("boom tok-acme boom");
      }, store()),
    );
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain("tok-acme");
    expect(text).toContain("[REDACTED]");
  });

  test("an owner with no token fails without running", async () => {
    let ran = false;
    const res = await handleSignedPush(
      post({ ...good, owner: "nobody" }),
      deps(async () => {
        ran = true;
        return { message: "" };
      }, store()),
    );
    const body = (await res.json()) as { exitCode: number; stderr: string };
    expect(ran).toBe(false);
    expect(body.exitCode).toBe(1);
    expect(body.stderr).toContain(
      "no GitHub App installation token for org 'nobody'",
    );
  });

  test("without a hint the push remote's org picks the token", async () => {
    const seen: { owner: unknown; token: unknown }[] = [];
    const res = await handleSignedPush(post({ ...good, owner: undefined }), {
      ...deps(async (r) => {
        seen.push({ owner: r.owner, token: r.token });
        return { message: "ok" };
      }, store()),
      remoteOwner: async () => "other",
    });
    expect(((await res.json()) as { exitCode: number }).exitCode).toBe(0);
    expect(seen).toEqual([{ owner: "other", token: "tok-other" }]);
  });

  test("without a hint, a non-GitHub remote or an org with no token refuses", async () => {
    for (const [remote, expected] of [
      [null, "not an https://github.com URL"],
      ["nobody", "no GitHub App installation token for org 'nobody'"],
    ] as const) {
      let ran = false;
      const res = await handleSignedPush(post({ ...good, owner: undefined }), {
        ...deps(async () => {
          ran = true;
          return { message: "" };
        }, store()),
        remoteOwner: async () => remote,
      });
      const body = (await res.json()) as { exitCode: number; stderr: string };
      expect(ran).toBe(false);
      expect(body.exitCode).toBe(1);
      expect(body.stderr).toContain(expected);
    }
  });

  test("a broker with no App tokens answers fallback", async () => {
    const res = await handleSignedPush(
      post(good),
      deps(async () => ({ message: "" })),
    );
    expect(await res.json()).toMatchObject({ fallback: true });
  });

  test("rejects non-POST, malformed, oversized and non-repo requests", async () => {
    const d = deps(async () => ({ message: "" }), store());
    expect(
      (await handleSignedPush(new Request("http://x/_signed-push"), d)).status,
    ).toBe(405);
    expect((await handleSignedPush(post("{nope"), d)).status).toBe(400);
    expect((await handleSignedPush(post({ cwd: 1 }), d)).status).toBe(400);
    expect((await handleSignedPush(post("x".repeat(70_000)), d)).status).toBe(
      413,
    );
    expect(
      (await handleSignedPush(post(good), { ...d, isRepo: async () => false }))
        .status,
    ).toBe(400);
  });
});

describe("createCredentialBrokerHandler signed-push wiring", () => {
  const run: SignedPushRunner = async () => ({ message: "ok" });
  const make = (extra: object = {}) =>
    createCredentialBrokerHandler({
      routes: () => [],
      appTokens: new AppTokenStore({ ownerTokens: { acme: "tok-acme" } }),
      signedPush: run,
      allowedHosts: () => ["127.0.0.1:1"],
      write: () => {},
      ...extra,
    });

  test("serves the endpoint when configured", async () => {
    const res = await make()(
      new Request(`http://127.0.0.1:1${SIGNED_PUSH_PATH}`, {
        method: "POST",
        headers: { host: "127.0.0.1:1" },
        body: JSON.stringify({ cwd: "/", args: [], owner: "acme" }),
      }),
    );
    // "/" is not a git repo in the sandbox of this test: 400, not 404.
    expect([200, 400]).toContain(res.status);
  });

  test("passes only the GitHub App git routes and the broker origin", async () => {
    const seen: Parameters<SignedPushRunner>[0][] = [];
    const policy = { methods: ["*"], paths: ["/acme/**"] };
    const res = await make({
      routes: () => [
        {
          name: "gh",
          kind: "git",
          upstream: "https://github.com",
          policy,
          credential: null,
          credentialSource: "github-app",
        },
        {
          name: "pat",
          kind: "git",
          upstream: "https://github.com",
          policy,
          credential: "pat-secret",
        },
        {
          name: "api",
          upstream: "https://api.example",
          policy,
          credential: "api-secret",
        },
      ],
      signedPush: async (r: Parameters<SignedPushRunner>[0]) => {
        seen.push(r);
        return { message: "ok" };
      },
    })(
      new Request(`http://127.0.0.1:1${SIGNED_PUSH_PATH}`, {
        method: "POST",
        headers: { host: "127.0.0.1:1" },
        body: JSON.stringify({ cwd: process.cwd(), args: [], owner: "acme" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.routes).toEqual([{ name: "gh", policy }]);
    expect(seen[0]?.brokerOrigin).toBe("http://127.0.0.1:1");
  });

  test("404s as an unknown route when not configured", async () => {
    const res = await make({ signedPush: undefined })(
      new Request(`http://127.0.0.1:1${SIGNED_PUSH_PATH}`, {
        method: "POST",
        headers: { host: "127.0.0.1:1" },
      }),
    );
    expect(res.status).toBe(404);
  });

  test("the Host check still applies", async () => {
    const res = await make()(
      new Request(`http://evil.example${SIGNED_PUSH_PATH}`, {
        method: "POST",
        headers: { host: "evil.example" },
      }),
    );
    expect(res.status).toBe(403);
  });
});

describe("createWorkerSignedPushRunner", () => {
  const dir = mkdtempSync(join(tmpdir(), "signed-push-runner-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const hang = join(dir, "hang.ts");
  writeFileSync(hang, "self.onmessage = () => {};\n");
  const echo = join(dir, "echo.ts");
  writeFileSync(
    echo,
    'self.onmessage = (e) => self.postMessage({ ok: true, message: "pushed " + e.data.cwd });\n',
  );
  const request = {
    cwd: "/tmp/work",
    args: ["origin", "main"],
    owner: "acme",
    token: "t",
    routes: [],
    brokerOrigin: "http://127.0.0.1:1",
  };

  test("resolves the worker's message", async () => {
    const run = createWorkerSignedPushRunner({ workerPath: echo });
    expect(await run(request)).toEqual({ message: "pushed /tmp/work" });
  });

  test("a hung worker is terminated and rejects after the timeout", async () => {
    const run = createWorkerSignedPushRunner({
      workerPath: hang,
      timeoutMs: 50,
    });
    await expect(run(request)).rejects.toThrow("signed-push: timed out");
    // The slot is released: the next push runs (and times out) again.
    await expect(run(request)).rejects.toThrow("signed-push: timed out");
  });

  test("refuses pushes beyond the concurrency cap", async () => {
    const run = createWorkerSignedPushRunner({
      workerPath: hang,
      timeoutMs: 200,
      maxConcurrent: 1,
    });
    const first = run(request);
    await expect(run(request)).rejects.toThrow("too many signed pushes");
    await expect(first).rejects.toThrow("timed out");
  });
});
