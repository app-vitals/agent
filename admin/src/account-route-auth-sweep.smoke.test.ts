/**
 * admin/src/account-route-auth-sweep.smoke.test.ts
 *
 * Every route of the accounts, account-images, principals, audit-events, agent-templates, account-repo-lookup,
 * account-allowed-services, secrets and GitHub Enterprise API apps must reject an unauthenticated request, or be
 * on an explicit public list with a reason. Mounted in-process with in-memory
 * fakes (no DB); each fake throws if an unauthenticated request reaches it.
 */

import { describe, expect, it } from "bun:test";
import {
  assertRoutesAuthenticated,
  type PublicRoute,
  type SweepApp,
  sweepRouteAuth,
} from "@app-vitals/agent-lib/route-auth-sweep";
import { sign } from "hono/jwt";
import { createAccountAllowedServicesApp } from "./account-allowed-services-api.ts";
import { createAccountImagesApp } from "./account-images-api.ts";
import { createAccountRepoLookupApp } from "./account-repo-lookup-api.ts";
import { createAccountsApp } from "./accounts-api.ts";
import { createAgentTemplatesApp } from "./agent-templates-api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { createAuditEventsApp } from "./audit-events-api.ts";
import type { CallerScope } from "./caller-scope.ts";
import { createGithubEnterpriseApp } from "./github-enterprise-api.ts";
import { createPrincipalsApp } from "./principals-api.ts";
import { createSecretsApp } from "./secrets-api.ts";

const sessionSecret = "s".repeat(32);

const agentTokenService = { validate: async () => null };

/** A fake service whose every method fails the test if it is reached. */
function unreachable<T>(): T {
  return new Proxy(
    {},
    {
      get: (_t, name) => () => {
        throw new Error(`${String(name)} must not be reached unauthenticated`);
      },
    },
  ) as T;
}

const base = { sessionSecret, agentTokenService };

// The sweep found no unauthenticated route in any of these apps, so every
// public list is empty. Add an entry (method, path, reason) to declare a route
// public; a stale entry fails the sweep.
const NO_PUBLIC_ROUTES: PublicRoute[] = [];

const apps: Array<[string, () => SweepApp]> = [
  [
    "accounts",
    () =>
      createAccountsApp({
        ...base,
        accountService: unreachable(),
        accountLifecycle: unreachable(),
      }),
  ],
  [
    "account-images",
    () =>
      createAccountImagesApp({
        ...base,
        registries: unreachable(),
        images: unreachable(),
        registration: unreachable(),
      }),
  ],
  [
    "audit-events",
    () => createAuditEventsApp({ ...base, reader: unreachable() }),
  ],
  ["principals", () => createPrincipalsApp({ ...base, lookup: unreachable() })],
  [
    "agent-templates",
    () =>
      createAgentTemplatesApp({
        ...base,
        templateService: unreachable(),
        callerScopeResolver: unreachable(),
      } as unknown as Parameters<typeof createAgentTemplatesApp>[0]),
  ],
  [
    "account-repo-lookup",
    () => createAccountRepoLookupApp({ ...base, lookup: unreachable() }),
  ],
  [
    "account-allowed-services",
    () =>
      createAccountAllowedServicesApp({
        ...base,
        allowlist: unreachable(),
        adder: unreachable(),
      }),
  ],
  [
    "secrets",
    () =>
      createSecretsApp({
        ...base,
        secrets: unreachable(),
        callerScopeResolver: unreachable(),
        getAgentAccountId: unreachable(),
      }),
  ],
  [
    "github-enterprise",
    () =>
      createGithubEnterpriseApp({
        ...base,
        appService: unreachable(),
        agentService: unreachable(),
        agentGitHubAppService: unreachable(),
      }),
  ],
];

describe("account module route authentication sweep", () => {
  it.each(apps)(
    "%s: no route answers unauthenticated requests",
    async (_n, make) => {
      const result = await sweepRouteAuth(make(), {
        publicRoutes: NO_PUBLIC_ROUTES,
      });
      expect(result.open).toEqual([]);
      expect(result.stale).toEqual([]);
      expect(result.checked).toBeGreaterThan(0);
      await assertRoutesAuthenticated(make(), {
        publicRoutes: NO_PUBLIC_ROUTES,
      });
    },
  );
});

// ─── Authenticated allow/deny matrix ─────────────────────────────────────────
// Every route the owner-settings work (tasks 2.2 to 2.6) opened to account
// owners, requested as each caller class with real session cookies and real
// auth middleware. Services are the unreachable stubs: a caller that passes
// auth reaches a stub, which throws (500); a refused caller never gets there.

/** A mounted app that takes full request init (headers, body). */
interface MatrixApp {
  routes: SweepApp["routes"];
  request(path: string, init?: RequestInit): Response | Promise<Response>;
}

const ACCOUNT_A = "acct-a";
const ACCOUNT_B = "acct-b";

type Caller =
  | "admin"
  | "ownerA"
  | "ownerB"
  | "memberA"
  | "bearerNonAdmin"
  | "bearerAdmin";

const CALLER_EMAILS: Record<string, string> = {
  admin: "admin@example.com",
  ownerA: "owner-a@example.com",
  ownerB: "owner-b@example.com",
  memberA: "member-a@example.com",
};

const SCOPES: Record<string, CallerScope> = {
  [CALLER_EMAILS.ownerA as string]: {
    kind: "scoped",
    accountId: ACCOUNT_A,
    agentIds: [],
    role: "owner",
  },
  [CALLER_EMAILS.ownerB as string]: {
    kind: "scoped",
    accountId: ACCOUNT_B,
    agentIds: [],
    role: "owner",
  },
  [CALLER_EMAILS.memberA as string]: {
    kind: "scoped",
    accountId: ACCOUNT_A,
    agentIds: [],
    role: "member",
  },
};

const callerScopeResolver = async (email: string): Promise<CallerScope> =>
  SCOPES[email] ?? { kind: "scoped", accountId: null, agentIds: [] };

const matrixAuth = {
  sessionSecret,
  agentTokenService,
  adminApiKeys: parseAdminApiKeys("root:tok-admin:*,worker:tok-agent:agent-1"),
  callerScopeResolver,
};

async function headersFor(caller: Caller): Promise<Record<string, string>> {
  if (caller === "bearerAdmin") return { Authorization: "Bearer tok-admin" };
  if (caller === "bearerNonAdmin") return { Authorization: "Bearer tok-agent" };
  const email = CALLER_EMAILS[caller] as string;
  const token = await sign(
    {
      userId: `u-${caller}`,
      email,
      isAdmin: caller === "admin",
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    sessionSecret,
    "HS256",
  );
  return { Cookie: `admin_session=${token}` };
}

interface MatrixRoute {
  method: string;
  /** Hono route pattern, as listed in app.routes. */
  pattern: string;
  body?: unknown;
  /** Extra query parameters the route requires. */
  query?: string;
  /**
   * The route never names an account in the request, so another account's
   * owner reaches it (it acts on, or is pinned to, their own account).
   */
  ownAccountOnly?: boolean;
}

const route = (
  method: string,
  pattern: string,
  extra: Partial<MatrixRoute> = {},
): MatrixRoute => ({ method, pattern, ...extra });

const registryBody = { name: "main", host: "registry.example.test" };
const imageBody = { registryId: "r1", repository: "team/agent", tag: "1.0.0" };
const appBody = {
  appId: "12345",
  slug: "example-installer",
  enterpriseSlug: "acme",
  privateKey: "made-up-key",
};

const MATRIX: Array<[app: string, routes: MatrixRoute[]]> = [
  [
    "account-images",
    [
      route("POST", "/accounts/:accountId/registries", { body: registryBody }),
      route("GET", "/accounts/:accountId/registries"),
      route("DELETE", "/accounts/:accountId/registries/:registryId"),
      route("PUT", "/accounts/:accountId/registries/:registryId/credential", {
        body: { credential: null },
      }),
      route("POST", "/accounts/:accountId/images", { body: imageBody }),
      route("GET", "/accounts/:accountId/images"),
      route("GET", "/accounts/:accountId/images/:imageId"),
      route("DELETE", "/accounts/:accountId/images/:imageId"),
      route("POST", "/accounts/:accountId/images/:imageId/re-resolve"),
    ],
  ],
  [
    "account-allowed-services",
    [
      route("GET", "/accounts/:accountId/allowed-services"),
      route("POST", "/accounts/:accountId/allowed-services", {
        body: imageBody,
      }),
      route("DELETE", "/accounts/:accountId/allowed-services/:id"),
      route("GET", "/accounts/:accountId/allowed-services/suggestions"),
    ],
  ],
  // An owner is pinned to their own account whatever `accountId` says.
  ["audit-events", [route("GET", "/audit-events", { ownAccountOnly: true })]],
  [
    "github-enterprise",
    [
      route("GET", "/github-enterprise/apps"),
      route("PUT", "/github-enterprise/apps/:role", { body: appBody }),
      route("DELETE", "/github-enterprise/apps/:role"),
      route("POST", "/github-enterprise/apps/:role/validate"),
      route("GET", "/github-enterprise/orgs"),
      route("POST", "/github-enterprise/refresh", { ownAccountOnly: true }),
      route("POST", "/github-enterprise/orgs/:org/install", {
        body: { agentId: "agent-1" },
      }),
      route("DELETE", "/github-enterprise/orgs/:org/install", {
        query: "agentId=agent-1",
      }),
    ],
  ],
];

/** Concrete request path for account A (query carries it where not in the path). */
function pathFor(r: MatrixRoute, accountId: string = ACCOUNT_A): string {
  const path = r.pattern
    .replace(":accountId", accountId)
    .replace(":registryId", "r1")
    .replace(":imageId", "i1")
    .replace(":id", "s1")
    .replace(":role", "installer")
    .replace(":org", "example-org");
  const params = new URLSearchParams(r.query);
  if (!r.pattern.includes(":accountId") && !r.ownAccountOnly) {
    params.set("accountId", accountId);
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

const matrixApps: Record<string, () => MatrixApp> = {
  "account-images": () =>
    createAccountImagesApp({
      ...matrixAuth,
      registries: unreachable(),
      images: unreachable(),
      registration: unreachable(),
    }),
  "account-allowed-services": () =>
    createAccountAllowedServicesApp({
      ...matrixAuth,
      allowlist: unreachable(),
      adder: unreachable(),
    }),
  "audit-events": () =>
    createAuditEventsApp({ ...matrixAuth, reader: unreachable() }),
  "github-enterprise": () =>
    createGithubEnterpriseApp({
      ...matrixAuth,
      appService: unreachable(),
      agentService: unreachable(),
      agentGitHubAppService: unreachable(),
    }),
};

type Expectation = "allowed" | "refused";

/** Account A is the account in every request path or query. */
const EXPECTED: Record<Caller, Expectation> = {
  admin: "allowed",
  ownerA: "allowed",
  ownerB: "refused",
  memberA: "refused",
  bearerNonAdmin: "refused",
  bearerAdmin: "allowed",
};

async function call(
  app: MatrixApp,
  caller: Caller,
  r: MatrixRoute,
  accountId: string = ACCOUNT_A,
) {
  const headers = await headersFor(caller);
  const res = await app.request(pathFor(r, accountId), {
    method: r.method,
    headers:
      r.body === undefined
        ? headers
        : { ...headers, "Content-Type": "application/json" },
    ...(r.body === undefined ? {} : { body: JSON.stringify(r.body) }),
  });
  return res.status;
}

describe("owner-settings routes: caller allow/deny matrix", () => {
  for (const [name, routes] of MATRIX) {
    const make = matrixApps[name] as () => MatrixApp;

    it(`${name}: the matrix names every route of the app`, () => {
      const real = new Set(
        make()
          .routes.filter((r) => r.method !== "ALL")
          .map((r) => `${r.method} ${r.path}`),
      );
      expect(new Set(routes.map((r) => `${r.method} ${r.pattern}`))).toEqual(
        real,
      );
    });

    for (const caller of Object.keys(EXPECTED) as Caller[]) {
      it(`${name}: ${caller} on every route`, async () => {
        const app = make();
        for (const r of routes) {
          const status = await call(app, caller, r);
          const allowed =
            EXPECTED[caller] === "allowed" ||
            (caller === "ownerB" && r.ownAccountOnly === true);
          const label = `${r.method} ${pathFor(r)}`;
          if (allowed) {
            // Past auth the unreachable service answers 500, never 401/403.
            expect([label, [401, 403].includes(status)]).toEqual([
              label,
              false,
            ]);
          } else {
            expect([label, status]).toEqual([label, 403]);
          }
        }
      });
    }

    it(`${name}: a member of account A is refused on account B's routes`, async () => {
      const app = make();
      for (const r of routes.filter((x) => x.ownAccountOnly !== true)) {
        const status = await call(app, "memberA", r, ACCOUNT_B);
        const label = `${r.method} ${pathFor(r, ACCOUNT_B)}`;
        expect([label, status]).toEqual([label, 403]);
      }
    });

    it(`${name}: an unauthenticated request gets 401 on every route`, async () => {
      const app = make();
      for (const r of routes) {
        const res = await app.request(pathFor(r), { method: r.method });
        expect([r.method, r.pattern, res.status]).toEqual([
          r.method,
          r.pattern,
          401,
        ]);
      }
    });
  }
});
