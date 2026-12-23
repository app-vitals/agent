import { describe, expect, it } from "bun:test";
import {
  type BrokerRoute,
  createCredentialBrokerHandler,
} from "./credential-broker.ts";
import {
  AppTokenStore,
  ownerFromRequest,
} from "./credential-broker-app-tokens.ts";
import {
  encodeBrokerHandoff,
  encodeTokensCommand,
  parseBrokerHandoff,
  parseTokensCommand,
} from "./credential-broker-protocol.ts";
import { toBrokerRoutes } from "./credential-broker-routes.ts";

const ACME = "unit-fake-acme-token-11";
const BETA = "unit-fake-beta-token-22";
const DEFAULT = "unit-fake-default-token-33";

describe("AppTokenStore", () => {
  it("selects the token by owner, case-insensitively, with no cross-owner fallback", () => {
    const s = new AppTokenStore({
      defaultToken: DEFAULT,
      ownerTokens: { acme: ACME, beta: BETA },
    });
    expect(s.tokenFor("acme")).toBe(ACME);
    expect(s.tokenFor("ACME")).toBe(ACME);
    expect(s.tokenFor("beta")).toBe(BETA);
    expect(s.tokenFor("gamma")).toBeNull();
    expect(s.tokenFor(null)).toBe(DEFAULT);
  });

  it("applies updates like the token files: failed owners keep their token, others are pruned", () => {
    const s = new AppTokenStore();
    s.apply({ defaultToken: DEFAULT, ownerTokens: { acme: ACME, beta: BETA } });
    s.apply({ ownerTokens: { acme: "unit-new-acme" }, failedOwners: ["beta"] });
    expect(s.tokenFor("acme")).toBe("unit-new-acme");
    expect(s.tokenFor("beta")).toBe(BETA);
    expect(s.tokenFor(null)).toBe(DEFAULT);
    s.apply({ ownerTokens: { acme: "unit-new-acme" } });
    expect(s.tokenFor("beta")).toBeNull();
    expect(s.secrets().sort()).toEqual(["unit-new-acme", DEFAULT].sort());
  });

  it("keeps a failed owner's token across repeated refreshes but never one that is omitted", () => {
    const s = new AppTokenStore();
    s.apply({ ownerTokens: { acme: ACME, beta: BETA, shadow: "unit-shadow" } });
    s.apply({ ownerTokens: { acme: ACME }, failedOwners: ["beta"] });
    s.apply({ ownerTokens: { acme: ACME }, failedOwners: ["beta"] });
    expect(s.tokenFor("beta")).toBe(BETA);
    expect(s.tokenFor("shadow")).toBeNull();
  });

  it("serves the default token for every owner while it holds no per-owner tokens", () => {
    const s = new AppTokenStore();
    expect(s.tokenFor("acme")).toBeNull();
    s.apply({ defaultToken: DEFAULT });
    expect(s.tokenFor("acme")).toBe(DEFAULT);
    expect(s.tokenFor("Beta")).toBe(DEFAULT);
    expect(s.tokenFor(null)).toBe(DEFAULT);
    s.apply({ defaultToken: DEFAULT, ownerTokens: { acme: ACME } });
    expect(s.tokenFor("acme")).toBe(ACME);
    expect(s.tokenFor("beta")).toBeNull();
    // A default-only (pinned) update drops the per-owner tokens, so the
    // default token is served again.
    s.apply({ defaultToken: "unit-pinned-refresh" });
    expect(s.tokenFor("acme")).toBe("unit-pinned-refresh");
    expect(s.tokenFor("beta")).toBe("unit-pinned-refresh");
  });

  it("drops the default token on clearDefault (a refused default owner)", () => {
    const s = new AppTokenStore();
    s.apply({ defaultToken: DEFAULT, ownerTokens: { acme: ACME } });
    s.apply({ ownerTokens: {}, clearDefault: true });
    expect(s.isEmpty).toBe(true);
    expect(s.tokenFor("acme")).toBeNull();
    expect(s.tokenFor(null)).toBeNull();
    // A minted default wins over clearDefault.
    s.apply({ defaultToken: DEFAULT, clearDefault: true });
    expect(s.tokenFor(null)).toBe(DEFAULT);
  });

  it("rejects an invalid owner name", () => {
    expect(() =>
      new AppTokenStore().apply({ ownerTokens: { "../etc": "x" } }),
    ).toThrow();
  });
});

describe("ownerFromRequest", () => {
  it("reads the repo owner of a git request", () => {
    expect(
      ownerFromRequest("git", "POST", "/Acme/app.git/git-upload-pack", ""),
    ).toBe("Acme");
    expect(ownerFromRequest("git", "GET", "/acme/app/other", "")).toBeNull();
  });
  it("reads the owner segment of a REST path", () => {
    expect(ownerFromRequest("http", "GET", "/repos/acme/app/pulls", "")).toBe(
      "acme",
    );
    expect(ownerFromRequest("http", "GET", "/orgs/beta", "")).toBe("beta");
    expect(ownerFromRequest("http", "GET", "/user", "")).toBeNull();
  });
});

describe("tokens protocol", () => {
  const snapshot = { defaultToken: DEFAULT, ownerTokens: { acme: ACME } };
  it("round-trips a tokens line and rejects malformed ones", () => {
    expect(parseTokensCommand(encodeTokensCommand(snapshot).trim())).toEqual(
      snapshot,
    );
    expect(parseTokensCommand("refresh")).toBeNull();
    expect(parseTokensCommand("tokens {nope")).toBeNull();
    expect(parseTokensCommand('tokens {"ownerTokens":{"a":1}}')).toBeNull();
  });
  it("carries the snapshot in the handoff", () => {
    const h = {
      apiUrl: "http://admin.test",
      agentId: "a1",
      apiKey: "unit-key",
      port: 0,
      appTokens: snapshot,
    };
    expect(parseBrokerHandoff(encodeBrokerHandoff(h).trim())).toEqual(h);
    expect(() =>
      parseBrokerHandoff(JSON.stringify({ ...h, appTokens: { x: 1 } })),
    ).toThrow("malformed");
  });
});

describe("github-app git route", () => {
  const route: BrokerRoute = {
    name: "git",
    kind: "git",
    upstream: "https://upstream.test",
    policy: { methods: ["*"], paths: ["/acme/**", "/beta/**", "/gamma/**"] },
    credential: null,
    credentialSource: "github-app",
  };
  const store = new AppTokenStore({
    defaultToken: DEFAULT,
    ownerTokens: { acme: ACME, beta: BETA },
  });

  async function call(path: string, appTokens: AppTokenStore = store) {
    const seen: string[] = [];
    const handler = createCredentialBrokerHandler({
      routes: () => [route],
      appTokens,
      write: () => {},
      fetch: (async (_url: string, init: RequestInit) => {
        seen.push(new Headers(init.headers).get("authorization") ?? "");
        return new Response("ok");
      }) as unknown as typeof fetch,
    });
    const res = await handler(new Request(`http://127.0.0.1:1${path}`));
    return { status: res.status, seen };
  }
  const basic = (t: string) =>
    `Basic ${Buffer.from(`x-access-token:${t}`).toString("base64")}`;

  it("sends the token of the request's owner", async () => {
    const a = await call("/git/acme/app.git/info/refs?service=git-upload-pack");
    expect(a.seen).toEqual([basic(ACME)]);
    const b = await call("/git/beta/lib.git/info/refs?service=git-upload-pack");
    expect(b.seen).toEqual([basic(BETA)]);
  });

  it("is unavailable for an in-scope owner without a token (never another owner's)", async () => {
    const r = await call("/git/gamma/x.git/info/refs?service=git-upload-pack");
    expect(r).toEqual({ status: 503, seen: [] });
  });

  it("sends the default token for a pinned single installation (no per-owner tokens)", async () => {
    const pinned = new AppTokenStore({
      defaultToken: DEFAULT,
      ownerTokens: {},
    });
    const r = await call(
      "/git/acme/app.git/info/refs?service=git-upload-pack",
      pinned,
    );
    expect(r).toEqual({ status: 200, seen: [basic(DEFAULT)] });
  });
});

describe("toBrokerRoutes github-app", () => {
  it("serves a git github-app route with a null credential and the source set", () => {
    const base = {
      id: "r1",
      name: "git",
      upstream: "https://github.com",
      policy: { methods: ["*"], paths: ["/acme/**"] },
      credential: { source: "github-app", value: null },
    };
    expect(toBrokerRoutes([{ ...base, kind: "git" }])).toEqual([
      {
        name: "git",
        kind: "git",
        upstream: "https://github.com",
        policy: { methods: ["*"], paths: ["/acme/**"] },
        credential: null,
        credentialSource: "github-app",
      },
    ]);
    expect(toBrokerRoutes([{ ...base, kind: "http" }])).toEqual([]);
  });
});
