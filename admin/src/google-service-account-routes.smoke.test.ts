/**
 * admin/src/google-service-account-routes.smoke.test.ts
 * Google service account routes through the real admin route table and auth
 * middleware in-process (app.request), over an in-memory Prisma double: who
 * may save one, who may read the token, and the console form. No DB, no
 * network.
 */

import { describe, expect, it } from "bun:test";
import { createAdminUIApp } from "./admin-ui.ts";
import { makeMockDeps, makeSessionCookie } from "./admin-ui.fixtures.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import {
  fakeGoogleTokenEndpoints,
  fakeGoogleTokenService,
  GOOGLE_READER,
  GOOGLE_UNLISTED,
  movableClock,
} from "./google-service-account.fixtures.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const ID = "agent-1";
const RUNTIME = "runtime-token";
const TOOLS = "tools-token";
const ADMIN = "admin-key";
const TOKEN = "made-up-google-token-1";
const base = `/agents/${ID}/credential-routes`;

const body = (email = GOOGLE_READER) => ({
  name: "logs",
  kind: "http",
  upstream: "https://logging.googleapis.com",
  credentialSource: `google-service-account:${email}`,
  policy: {
    methods: ["GET"],
    paths: ["/v2/**"],
    rules: [{ method: "POST", path: "/v2/entries:list" }],
  },
});

/** The slice of PrismaClient the route service uses. */
function prismaDouble() {
  const rows: Record<string, unknown>[] = [];
  const prisma = {
    agent: {
      findUnique: async () => ({
        id: ID,
        accountId: "acct-1",
        repos: [],
        createdAt: new Date(0),
      }),
    },
    agentMarketplace: { findMany: async () => [] },
    agentCredentialRoute: {
      findMany: async ({ where }: { where: { sourceKind?: string } }) =>
        rows.filter(
          (r) => !where.sourceKind || r.sourceKind === where.sourceKind,
        ),
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `r${rows.length + 1}`, source: "custom", ...data };
        rows.push(row);
        return row;
      },
    },
  };
  return { rows, prisma };
}

function setup(allowlist: readonly string[] = [GOOGLE_READER]) {
  const clock = movableClock("2026-01-01T00:00:00Z");
  const google = fakeGoogleTokenEndpoints(clock);
  const { rows, prisma } = prismaDouble();
  const service = new AgentCredentialRouteService(
    prisma as never,
    makeTokenCrypto(`${"0".repeat(63)}1`),
    clock,
    undefined,
    undefined,
    undefined,
    undefined,
    fakeGoogleTokenService(clock, google, allowlist),
  );
  const app = createAdminApp({
    agentService: { exists: async () => true },
    agentTokenService: {
      validate: async (raw: string) =>
        raw === RUNTIME || raw === TOOLS
          ? { agentId: ID, kind: raw === RUNTIME ? "runtime" : "tools" }
          : null,
    },
    agentMemberService: {
      listByEmail: async () => [],
      exists: async () => false,
    },
    agentCredentialRouteService: service,
    sessionSecret: "s".repeat(32),
    adminApiKeys: parseAdminApiKeys(`admin:${ADMIN}:*`),
  } as unknown as AdminDeps);
  const send = (
    token: string | null,
    method: string,
    path: string,
    json?: unknown,
  ) =>
    app.request(path, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
  return { google, rows, service, send };
}

describe("route API", () => {
  it("saves a listed account and shows its name, never a token", async () => {
    const { send, google } = setup();
    const created = await send(ADMIN, "POST", base, body());
    expect(created.status).toBe(201);
    const { route } = (await created.json()) as {
      route: Record<string, unknown>;
    };
    expect(route).toMatchObject({
      credentialSource: `google-service-account:${GOOGLE_READER}`,
      credentialValue: null,
      policy: body().policy,
    });
    for (const token of [ADMIN, TOOLS, RUNTIME]) {
      const list = await send(token, "GET", base);
      expect(list.status).toBe(200);
      expect(await list.text()).toContain(GOOGLE_READER);
    }
    expect(google.calls).toEqual([]);
  });

  it("answers 422 for an unlisted account without naming the listed ones", async () => {
    for (const allowlist of [[], [GOOGLE_READER]]) {
      const { send, rows } = setup(allowlist);
      const res = await send(ADMIN, "POST", base, body(GOOGLE_UNLISTED));
      expect(res.status).toBe(422);
      expect(await res.text()).not.toContain(GOOGLE_READER);
      expect(rows).toEqual([]);
    }
  });

  it("mints for the agent's runtime token only", async () => {
    const { send, google } = setup();
    await send(ADMIN, "POST", base, body());
    for (const token of [TOOLS, ADMIN]) {
      const res = await send(token, "GET", `${base}/resolved`);
      expect(res.status).toBe(403);
      expect((await send(TOOLS, "POST", base, body())).status).toBe(403);
    }
    expect((await send(null, "GET", `${base}/resolved`)).status).toBe(401);
    expect(google.calls).toEqual([]);

    const res = await send(RUNTIME, "GET", `${base}/resolved`);
    expect(res.status).toBe(200);
    const { routes } = (await res.json()) as {
      routes: { name: string; credential: unknown }[];
    };
    expect(routes.find((r) => r.name === "logs")?.credential).toEqual({
      source: "literal",
      value: TOKEN,
    });
  });
});

describe("console form", () => {
  const post = async (
    service: AgentCredentialRouteService,
    fields: Record<string, string>,
  ) =>
    createAdminUIApp(
      makeMockDeps({ agentCredentialRouteService: service }),
    ).request(`/admin/agents/${ID}/credential-routes`, {
      method: "POST",
      headers: {
        Cookie: `admin_session=${await makeSessionCookie()}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        name: "logs",
        kind: "http",
        upstream: "https://logging.googleapis.com",
        methods: "GET",
        paths: "/v2/**",
        ...fields,
      }).toString(),
    });
  const location = (res: Response) =>
    decodeURIComponent(res.headers.get("location") ?? "");

  it("adds a route for a listed account and refuses an unlisted one", async () => {
    const { service, rows } = setup();
    const refused = await post(service, {
      secretMode: "google",
      googleServiceAccount: GOOGLE_UNLISTED,
    });
    expect(location(refused)).toContain("allowlist");
    expect(location(await post(service, { secretMode: "google" }))).toContain(
      "routeError",
    );
    expect(rows).toEqual([]);

    const saved = await post(service, {
      secretMode: "google",
      googleServiceAccount: GOOGLE_READER,
    });
    expect(saved.status).toBe(302);
    expect(location(saved)).not.toContain("routeError");
    expect(rows).toMatchObject([
      { sourceKind: "google-service-account", sourceRef: GOOGLE_READER },
    ]);
  });
});
