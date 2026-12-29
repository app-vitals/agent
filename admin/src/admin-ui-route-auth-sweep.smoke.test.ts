/**
 * admin/src/admin-ui-route-auth-sweep.smoke.test.ts
 *
 * Every route of the admin UI app (createAdminUIApp) must redirect an
 * unauthenticated request to login, answer 401/403, or be on the explicit
 * public list with a reason. In-process, no DB: services are stubs that
 * throw if an unauthenticated request ever reaches them.
 */

import { describe, expect, it } from "bun:test";
import {
  assertRoutesAuthenticated,
  type PublicRoute,
  type SweepApp,
} from "@app-vitals/agent-lib/route-auth-sweep";
import { Hono } from "hono";
import { makeSessionCookie } from "./admin-ui.fixtures.ts";
import { type AdminUIDeps, createAdminUIApp } from "./admin-ui.ts";
import type { CallerScope } from "./caller-scope.ts";

const sessionSecret = "s".repeat(32);

/** A service stub whose every method fails the test if reached. */
function unreachable(): unknown {
  return new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === "then") return undefined;
        return () => {
          throw new Error(`service reached unauthenticated: ${String(prop)}`);
        };
      },
    },
  );
}

const get = (path: string, reason: string): PublicRoute => ({
  method: "GET",
  path,
  reason,
});

// Routes reachable without a session. Anything not listed must redirect to
// login or answer 401/403.
const PUBLIC: PublicRoute[] = [
  get("/admin/login", "login page"),
  get("/admin/auth/google", "starts the Google sign-in flow"),
  get("/admin/auth/callback", "completes the Google sign-in flow"),
  get("/admin/auth/okta", "starts the Okta sign-in flow"),
  get("/admin/auth/okta/callback", "completes the Okta sign-in flow"),
  get("/admin/manifest.webmanifest", "PWA manifest, fetched without cookies"),
  get("/admin/sw.js", "PWA service worker, fetched without cookies"),
  get("/admin/offline.html", "PWA offline page"),
  get("/admin/icons/:filename", "static PWA icons"),
  get("/admin/dev-login", "404 unless dev auth is allowed"),
  get(
    "/admin/provision",
    "legacy redirect to /admin/agents/new, which requires a session",
  ),
];

function makeApp(): SweepApp {
  const deps = {
    prisma: unreachable(),
    auditEvents: unreachable(),
    agentEnvService: unreachable(),
    agentCronJobService: unreachable(),
    agentToolService: unreachable(),
    agentTokenService: unreachable(),
    agentPluginService: unreachable(),
    agentMemberService: unreachable(),
    agentService: unreachable(),
    provisioner: unreachable(),
    serviceIntegrations: unreachable(),
    chatService: unreachable(),
    slack: unreachable(),
    secretStore: unreachable(),
    accountServices: unreachable(),
    decrypt: () => "",
    sessionSecret,
    googleClient: unreachable(),
    googleClientId: "id",
    googleClientSecret: "secret",
    oktaClient: unreachable(),
    oktaClientId: "okta-id",
    oktaClientSecret: "okta-secret",
    oktaIssuer: "https://okta.example.com",
    adminAllowedEmails: ["admin@example.com"],
    slackClient: unreachable(),
    githubAppClient: unreachable(),
    appBaseUrl: "http://localhost",
    devAuthEnabled: false,
    // Push on, so /admin/push/notify exercises its bearer-token check.
    pushService: unreachable(),
    vapidPublicKey: "vapid-public-key",
    pushWebhookToken: "push-webhook-token",
  } as unknown as AdminUIDeps;
  const app = createAdminUIApp(deps);
  // The sweep fills path params with "1", which fails the constrained
  // `:section{general|...}` pattern and would 404 before auth runs. Request
  // that route with a real section instead.
  return {
    routes: app.routes.map((r) =>
      r.path.startsWith("/admin/agents/:id/:section{")
        ? { ...r, path: "/admin/agents/:id/general" }
        : r,
    ),
    request: (path, init) => app.request(path, init),
  };
}

describe("admin UI route authentication sweep", () => {
  it("every route redirects to login, rejects, or is declared public", async () => {
    await assertRoutesAuthenticated(makeApp(), {
      publicRoutes: PUBLIC,
      loginPath: "/admin/login",
    });
  });

  it("covers the whole app", async () => {
    const app = makeApp();
    expect(app.routes.length).toBeGreaterThan(70);
  });

  it("includes the audit events page", () => {
    expect(
      makeApp().routes.some(
        (r) => r.method === "GET" && r.path === "/admin/audit-events",
      ),
    ).toBe(true);
  });

  it("flags an undeclared open route", async () => {
    const open = new Hono();
    open.get("/admin/open", (c) => c.json({ ok: true }));
    await expect(
      assertRoutesAuthenticated(open, { loginPath: "/admin/login" }),
    ).rejects.toThrow("GET /admin/open");
  });
});

// ─── Authenticated allow/deny matrix ─────────────────────────────────────────
// The pages and actions the owner-settings work (tasks 2.2 to 2.6) opened to
// account owners, requested as each caller class through the real session
// middleware and page guards. Services are throwing stubs: a caller that
// passes the guards reaches one (500); a refused caller never does.

/** A mounted app that takes full request init (headers, body). */
interface MatrixApp {
  routes: SweepApp["routes"];
  request(path: string, init?: RequestInit): Response | Promise<Response>;
}

const ACCOUNT_A = "acct-a";
const ACCOUNT_B = "acct-b";

type Persona =
  | "admin"
  | "ownerA"
  | "ownerB"
  | "memberA"
  | "bearerNonAdmin"
  | "bearerAdmin";

const PERSONA_EMAIL = {
  admin: "admin@example.com",
  ownerA: "owner-a@example.com",
  ownerB: "owner-b@example.com",
  memberA: "member-a@example.com",
};

const SCOPES: Record<string, CallerScope> = {
  "owner-a@example.com": {
    kind: "scoped",
    accountId: ACCOUNT_A,
    agentIds: [],
    role: "owner",
  },
  "owner-b@example.com": {
    kind: "scoped",
    accountId: ACCOUNT_B,
    agentIds: [],
    role: "owner",
  },
  "member-a@example.com": {
    kind: "scoped",
    accountId: ACCOUNT_A,
    agentIds: [],
    role: "member",
  },
};

function makeMatrixApp(): MatrixApp {
  const deps = {
    prisma: unreachable(),
    auditEvents: unreachable(),
    agentEnvService: unreachable(),
    agentCronJobService: unreachable(),
    agentToolService: unreachable(),
    agentTokenService: unreachable(),
    agentPluginService: unreachable(),
    agentMemberService: unreachable(),
    agentService: unreachable(),
    provisioner: unreachable(),
    serviceIntegrations: unreachable(),
    chatService: unreachable(),
    slack: unreachable(),
    decrypt: () => "",
    sessionSecret: "test-admin-session-secret-32-bytes!",
    googleClient: unreachable(),
    googleClientId: "id",
    googleClientSecret: "secret",
    oktaClient: unreachable(),
    oktaClientId: "okta-id",
    oktaClientSecret: "okta-secret",
    oktaIssuer: "https://okta.example.com",
    adminAllowedEmails: [PERSONA_EMAIL.admin],
    slackClient: unreachable(),
    githubAppClient: unreachable(),
    appBaseUrl: "http://localhost",
    devAuthEnabled: false,
    callerScopeResolver: async (email: string) =>
      email === PERSONA_EMAIL.admin
        ? { kind: "all" }
        : (SCOPES[email] ?? { kind: "scoped", accountId: null, agentIds: [] }),
    accountServices: {
      accounts: {
        getByMemberEmail: async (email: string) => {
          const scope = SCOPES[email];
          const accountId = scope?.kind === "scoped" ? scope.accountId : null;
          return accountId ? { id: accountId, name: accountId } : null;
        },
        listWithCounts: async () => [
          { id: ACCOUNT_A, name: ACCOUNT_A },
          { id: ACCOUNT_B, name: ACCOUNT_B },
        ],
        getWithCounts: unreachable(),
        countAgents: unreachable(),
        listAgents: unreachable(),
        update: unreachable(),
      },
      members: {
        getByEmail: async (email: string) => {
          const scope = SCOPES[email];
          return scope?.kind === "scoped" && scope.accountId
            ? { email, accountId: scope.accountId, role: scope.role }
            : null;
        },
        listByAccount: unreachable(),
        add: unreachable(),
        remove: unreachable(),
        promote: unreachable(),
        demote: unreachable(),
      },
    },
    accountImagesApi: () => {
      throw new Error("images api reached");
    },
    allowedServices: {
      allowlist: unreachable(),
      adder: unreachable(),
      registries: unreachable(),
    },
    githubEnterpriseApi: () => {
      throw new Error("github enterprise api reached");
    },
    secretStore: unreachable(),
  } as unknown as AdminUIDeps;
  return createAdminUIApp(deps);
}

interface PageRoute {
  method: string;
  /** Hono pattern, as listed in app.routes. */
  pattern: string;
  /** Concrete path for account A. */
  path: string;
  /**
   * The page never takes another account: an owner of any account is let in
   * and sees only their own (the audit events page).
   */
  ownAccountOnly?: boolean;
}

const q = `?accountId=${ACCOUNT_A}`;
const PAGES: PageRoute[] = [
  {
    method: "GET",
    pattern: "/admin/settings/registries",
    path: `/admin/settings/registries${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/registries",
    path: `/admin/settings/registries${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/registries/:id/delete",
    path: `/admin/settings/registries/r1/delete${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/registries/:id/credential",
    path: `/admin/settings/registries/r1/credential${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/registries/:id/credential/clear",
    path: `/admin/settings/registries/r1/credential/clear${q}`,
  },
  {
    method: "GET",
    pattern: "/admin/settings/images",
    path: `/admin/settings/images${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/images",
    path: `/admin/settings/images${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/images/:id/re-resolve",
    path: `/admin/settings/images/i1/re-resolve${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/images/:id/delete",
    path: `/admin/settings/images/i1/delete${q}`,
  },
  {
    method: "GET",
    pattern: "/admin/settings/allowed-services",
    path: `/admin/settings/allowed-services${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/allowed-services/add",
    path: `/admin/settings/allowed-services/add${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/allowed-services/delete",
    path: `/admin/settings/allowed-services/delete${q}`,
  },
  {
    method: "GET",
    pattern: "/admin/settings/github-enterprise",
    path: `/admin/settings/github-enterprise${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/github-enterprise/apps/:role",
    path: `/admin/settings/github-enterprise/apps/installer${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/github-enterprise/apps/:role/validate",
    path: `/admin/settings/github-enterprise/apps/installer/validate${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/github-enterprise/apps/:role/delete",
    path: `/admin/settings/github-enterprise/apps/installer/delete${q}`,
  },
  {
    method: "GET",
    pattern: "/admin/settings/secrets",
    path: `/admin/settings/secrets${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/secrets",
    path: `/admin/settings/secrets${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/secrets/:secretId/replace",
    path: `/admin/settings/secrets/s1/replace${q}`,
  },
  {
    method: "GET",
    pattern: "/admin/settings/secrets/:secretId/delete",
    path: `/admin/settings/secrets/s1/delete${q}`,
  },
  {
    method: "POST",
    pattern: "/admin/settings/secrets/:secretId/delete",
    path: `/admin/settings/secrets/s1/delete${q}`,
  },
  {
    method: "GET",
    pattern: "/admin/audit-events",
    path: "/admin/audit-events",
    ownAccountOnly: true,
  },
];

async function pageStatus(
  app: MatrixApp,
  who: Persona,
  r: PageRoute,
  accountId: string = ACCOUNT_A,
) {
  const headers: Record<string, string> = {};
  if (who === "bearerAdmin") headers.Authorization = "Bearer tok-admin";
  else if (who === "bearerNonAdmin") headers.Authorization = "Bearer tok-agent";
  else {
    const email = PERSONA_EMAIL[who];
    headers.Cookie = `admin_session=${await makeSessionCookie(
      "test-admin-session-secret-32-bytes!",
      `u-${who}`,
      email,
      who === "admin",
    )}`;
  }
  const res = await app.request(r.path, {
    method: r.method,
    headers:
      r.method === "POST"
        ? { ...headers, "Content-Type": "application/x-www-form-urlencoded" }
        : headers,
    redirect: "manual",
    ...(r.method === "POST" ? { body: `accountId=${accountId}` } : {}),
  });
  return { status: res.status, location: res.headers.get("location") };
}

describe("owner-settings pages: caller allow/deny matrix", () => {
  it("the matrix names every owner-settings route of the app", () => {
    const app = makeMatrixApp();
    const real = new Set(
      app.routes
        .filter(
          (r) =>
            r.method !== "ALL" &&
            /^\/admin\/(settings\/(registries|images|allowed-services|github-enterprise|secrets)|audit-events)/.test(
              r.path,
            ),
        )
        .map((r) => `${r.method} ${r.path}`),
    );
    expect(new Set(PAGES.map((r) => `${r.method} ${r.pattern}`))).toEqual(real);
  });

  const personas: Array<[Persona, "allowed" | "refused"]> = [
    ["admin", "allowed"],
    ["ownerA", "allowed"],
    ["ownerB", "refused"],
    ["memberA", "refused"],
    ["bearerNonAdmin", "login"] as never,
    ["bearerAdmin", "login"] as never,
  ];
  for (const [who, expectation] of personas as Array<[Persona, string]>) {
    it(`${who} on every page (account A in the request): ${expectation}`, async () => {
      const app = makeMatrixApp();
      for (const r of PAGES) {
        const { status, location } = await pageStatus(app, who, r);
        const label = `${r.method} ${r.path}`;
        if (expectation === "allowed") {
          // Past the guards a throwing stub answers; never a refusal or login.
          expect([
            label,
            [401, 403].includes(status),
            location?.includes("/admin/login") ?? false,
          ]).toEqual([label, false, false]);
        } else if (
          expectation === "refused" &&
          who === "ownerB" &&
          r.ownAccountOnly
        ) {
          expect([label, [401, 403].includes(status)]).toEqual([label, false]);
        } else if (expectation === "refused") {
          expect([label, status]).toEqual([label, 403]);
        } else {
          // Pages take a browser session only: a bearer token is signed out.
          const signedOut =
            status === 401 ||
            (status === 302 && !!location?.startsWith("/admin/login"));
          expect([label, signedOut]).toEqual([label, true]);
        }
      }
    });
  }

  it("a member of account A is refused on every account B page", async () => {
    const app = makeMatrixApp();
    for (const r of PAGES.filter((x) => !x.ownAccountOnly)) {
      const pageB = {
        ...r,
        path: r.path.replace("acct-a", ACCOUNT_B),
      };
      const { status } = await pageStatus(app, "memberA", pageB, ACCOUNT_B);
      const label = `${r.method} ${pageB.path}`;
      expect([label, status]).toEqual([label, 403]);
    }
  });
});
