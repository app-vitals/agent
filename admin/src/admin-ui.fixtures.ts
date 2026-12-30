/**
 * admin/src/admin-ui.fixtures.ts
 * Shared test doubles for the admin UI smoke tests (createAdminUIApp deps,
 * session cookies, OAuth clients). Extracted from admin-ui.smoke.test.ts so
 * the coding extension's relocated UI smoke tests (admin/src/coding/) build
 * on the same doubles (AEP-3.2).
 */

import { sign } from "hono/jwt";
import type {
  AdminUIDeps,
  AdminUIGithubAppClient,
  AdminUISlackClient,
} from "./admin-ui.ts";
import type { SlackAppDetails } from "./agent-slack-app.ts";
import type {
  GoogleAuthClient,
  GoogleTokenResponse,
  GoogleUserInfo,
} from "./google-auth-client.ts";
import { GOOGLE_ISSUER, OidcKeyCache } from "./oidc-id-token.ts";
import type {
  OktaAuthClient,
  OktaTokenResponse,
  OktaUserInfo,
} from "./okta-auth-client.ts";
import { singleAccountTx } from "./test-support/single-account-tx.ts";

// ─── Constants ────────────────────────────────────────────────────────────────

export const SESSION_SECRET: string = "test-admin-session-secret-32-bytes!";
export const GOOGLE_CLIENT_ID: string = "test-google-client-id";
export const GOOGLE_CLIENT_SECRET: string = "test-google-client-secret";
export const OKTA_CLIENT_ID: string = "test-okta-client-id";
export const OKTA_CLIENT_SECRET: string = "test-okta-client-secret";
export const OKTA_ISSUER: string = "https://example.okta.com/oauth2/default";
export const ADMIN_ALLOWED_EMAILS: string[] = ["admin@example.com"];
export const AGENT_ID: string = "agent-test-123";
export const CRON_ID: string = "cron-test-456";
export const TOOL_ID: string = "tool-test-789";
export const TOKEN_ID: string = "token-test-abc";

// ─── Mock fixtures ────────────────────────────────────────────────────────────

export const MOCK_CRON = {
  id: CRON_ID,
  agentId: AGENT_ID,
  source: "custom",
  schedule: "0 * * * *",
  prompt: "check status",
  channel: "C123456",
  user: null,
  enabled: true,
  name: null,
  system: false,
  parentCronId: null,
  lockdownDisabledAt: null,
  runRequestedAt: null,
  runRequestedBy: null,
  silent: false,
  preCheck: null,
  createdAt: new Date("2024-01-01"),
  updatedAt: new Date("2024-01-01"),
};

export const MOCK_TOOL = {
  id: TOOL_ID,
  agentId: AGENT_ID,
  source: "custom",
  pattern: "Bash(git:*)",
  enabled: true,
  createdAt: new Date("2024-01-01"),
  updatedAt: new Date("2024-01-01"),
};

export const MOCK_TOKEN = {
  id: TOKEN_ID,
  agentId: AGENT_ID,
  token: "hashed-token-value",
  label: "CI token",
  kind: "runtime" as const,
  createdAt: new Date("2024-01-01"),
  revokedAt: null,
};

// ─── JWT helper ───────────────────────────────────────────────────────────────

export async function makeSessionCookie(
  secret = SESSION_SECRET,
  userId = "google-sub-123",
  email = "admin@example.com",
  isAdmin = true,
): Promise<string> {
  return sign(
    {
      userId,
      email,
      isAdmin,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    secret,
    "HS256",
  );
}

// ─── Test OIDC ID tokens ──────────────────────────────────────────────────────

/** OIDC nonce carried by the oauth_state cookie of the callback smoke tests. */
export const TEST_OIDC_NONCE: string = "test-oidc-nonce";
export const TEST_OIDC_KID: string = "test-oidc-kid";

interface TestOidcKeys {
  privateKey: CryptoKey;
  jwk: JsonWebKey & { kid: string; alg: string; use: string };
}

let testOidcKeys: Promise<TestOidcKeys> | undefined;

/** One RS256 keypair per test process, generated on first use. */
function getTestOidcKeys(): Promise<TestOidcKeys> {
  testOidcKeys ??= (async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    return {
      privateKey: pair.privateKey,
      jwk: { ...jwk, kid: TEST_OIDC_KID, alg: "RS256", use: "sig" },
    };
  })();
  return testOidcKeys;
}

export interface MakeTestIdTokenOptions {
  sub: string;
  iss: string;
  aud: string;
  nonce?: string;
  /** Seconds since epoch; defaults to one hour from now. */
  exp?: number;
  /** Signs with this key id header instead of the served key's. */
  kid?: string;
}

/** Signs an ID token with the shared test key (served by makeTestOidcKeyCache). */
export async function makeTestIdToken(
  opts: MakeTestIdTokenOptions,
): Promise<string> {
  const keys = await getTestOidcKeys();
  const b64 = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64({ alg: "RS256", typ: "JWT", kid: opts.kid ?? TEST_OIDC_KID })}.${b64(
    {
      iss: opts.iss,
      aud: opts.aud,
      sub: opts.sub,
      nonce: "nonce" in opts ? opts.nonce : TEST_OIDC_NONCE,
      iat: now,
      exp: opts.exp ?? now + 3600,
    },
  )}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keys.privateKey,
    new TextEncoder().encode(data),
  );
  return `${data}.${Buffer.from(sig).toString("base64url")}`;
}

/**
 * OidcKeyCache whose fetch function serves the test public key: the Okta
 * discovery document for OKTA_ISSUER and a JWKS for every other URL (Google's
 * pinned JWKS URL included), so no request leaves the process.
 */
export function makeTestOidcKeyCache(): OidcKeyCache {
  const fetchFn = (async (url: string | URL | Request) => {
    const u = String(url);
    const keys = await getTestOidcKeys();
    if (u === `${OKTA_ISSUER}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: OKTA_ISSUER,
        jwks_uri: `${OKTA_ISSUER}/v1/keys`,
      });
    }
    return Response.json({ keys: [keys.jwk] });
  }) as typeof fetch;
  return new OidcKeyCache({ fetchFn });
}

// ─── Mock Google client ───────────────────────────────────────────────────────

export interface MakeGoogleClientOptions {
  exchangeCode?: (params: unknown) => Promise<GoogleTokenResponse>;
  getUserInfo?: (accessToken: string) => Promise<GoogleUserInfo>;
}

export function makeGoogleClient(
  overrides?: MakeGoogleClientOptions,
): GoogleAuthClient {
  const getUserInfo: (accessToken: string) => Promise<GoogleUserInfo> =
    overrides?.getUserInfo ??
    (() =>
      Promise.resolve({
        sub: "google-sub-123",
        email: "admin@example.com",
        email_verified: true,
        name: "Admin User",
      }));
  return {
    exchangeCode:
      overrides?.exchangeCode ??
      (async () => ({
        accessToken: "test-access-token",
        refreshToken: "test-refresh-token",
        expiresIn: 3600,
        // Valid token for the identity getUserInfo will return, so the
        // callback's subject-match check passes by default.
        idToken: await makeTestIdToken({
          sub: (await getUserInfo("test-access-token")).sub,
          iss: GOOGLE_ISSUER,
          aud: GOOGLE_CLIENT_ID,
        }),
      })),
    getUserInfo,
  };
}

// ─── Mock Okta client ─────────────────────────────────────────────────────────

export interface MakeOktaClientOptions {
  getAuthorizationUrl?: (params: unknown) => string;
  exchangeCode?: (params: unknown) => Promise<OktaTokenResponse>;
  getUserInfo?: (accessToken: string) => Promise<OktaUserInfo>;
}

export function makeOktaClient(
  overrides?: MakeOktaClientOptions,
): OktaAuthClient {
  const getUserInfo: (accessToken: string) => Promise<OktaUserInfo> =
    overrides?.getUserInfo ??
    (() =>
      Promise.resolve({
        sub: "okta-sub-123",
        email: "admin@example.com",
        email_verified: true,
        name: "Admin User",
      }));
  return {
    getAuthorizationUrl:
      overrides?.getAuthorizationUrl ??
      ((params: {
        clientId: string;
        redirectUri: string;
        state: string;
        scope?: string;
        codeChallenge?: string;
        nonce?: string;
      }) => {
        const query = new URLSearchParams({
          client_id: params.clientId,
          redirect_uri: params.redirectUri,
          response_type: "code",
          scope: params.scope ?? "openid profile email",
          state: params.state,
        });
        if (params.codeChallenge) {
          query.set("code_challenge", params.codeChallenge);
          query.set("code_challenge_method", "S256");
        }
        if (params.nonce) query.set("nonce", params.nonce);
        return `${OKTA_ISSUER}/v1/authorize?${query.toString()}`;
      }),
    exchangeCode:
      overrides?.exchangeCode ??
      (async () => ({
        accessToken: "test-okta-access-token",
        refreshToken: "test-okta-refresh-token",
        expiresIn: 3600,
        idToken: await makeTestIdToken({
          sub: (await getUserInfo("test-okta-access-token")).sub,
          iss: OKTA_ISSUER,
          aud: OKTA_CLIENT_ID,
        }),
      })),
    getUserInfo,
  };
}

// ─── Mock deps ────────────────────────────────────────────────────────────────

export const BASE_SLACK_CLIENT: AdminUISlackClient = {
  createAppManifest: async () => ({
    appId: "A123456",
    oauthRedirectUrl: "https://slack.com/oauth/authorize?client_id=123",
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    signingSecret: "test-signing-secret",
  }),
  updateAppManifest: async () => {},
  exchangeOAuthCode: async () => ({ botToken: "xoxb-mock-bot-token" }),
  authTest: async () => ({ userId: "U0AALR8M69X" }),
};

export const BASE_GITHUB_APP_CLIENT: AdminUIGithubAppClient = {
  exchangeManifestCode: async () => ({
    appId: "999111",
    slug: "test-shipwright-agent",
    pem: "-----BEGIN RSA PRIVATE KEY-----\nmock\n-----END RSA PRIVATE KEY-----",
    clientId: "gh-app-client-id",
    clientSecret: "gh-app-client-secret",
  }),
};

/** In-memory runtime credential record: records every set() in `setCalls`. */
export function makeFakeRuntimeCredentials(initial: string[] = []) {
  const stored = new Set(initial);
  const setCalls: Array<Record<string, string>> = [];
  return {
    setCalls,
    names: async () => [...stored],
    set: async (_agentId: string, values: Record<string, string>) => {
      setCalls.push(values);
      for (const k of Object.keys(values)) stored.add(k);
      return [...stored].map((name) => ({ name, updatedAt: "" }));
    },
    delete: async (_agentId: string, names: string[]) => {
      for (const n of names) stored.delete(n);
      return names.length;
    },
  };
}

/** The agents' Slack app details, in memory, for any agent id. */
export function makeFakeSlackApps(
  initial: SlackAppDetails = {},
): NonNullable<AdminUIDeps["agentSlackAppService"]> {
  const stored: SlackAppDetails = { ...initial };
  return {
    read: async () => ({ ...stored }),
    save: async (_agentId, details) => {
      Object.assign(stored, details);
    },
    view: async () => ({
      appId: stored.appId ?? null,
      clientId: stored.clientId ?? null,
      hasClientSecret: Boolean(stored.clientSecret),
      hasSigningSecret: Boolean(stored.signingSecret),
    }),
  };
}

export function makeMockDeps(
  overrides?: Partial<Omit<AdminUIDeps, "slackClient" | "githubAppClient">> & {
    slackClient?: Partial<AdminUISlackClient>;
    githubAppClient?: Partial<AdminUIGithubAppClient>;
  },
): AdminUIDeps {
  const {
    slackClient: slackClientOverride,
    githubAppClient: githubAppClientOverride,
    ...rest
  } = overrides ?? {};
  return {
    prisma: {
      agent: {
        findMany: async () => [
          {
            id: AGENT_ID,
            name: "Test Agent",
            slackId: "U123456",
            createdAt: new Date("2024-01-01"),
          },
        ],
        findUnique: async () => ({
          id: AGENT_ID,
          name: "Test Agent",
          slackId: "U123456",
          selfHosted: false,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          repos: [],
        }),
        create: async () => ({
          id: AGENT_ID,
          name: "Test Agent",
          slackId: "U123456",
          selfHosted: false,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          repos: [],
        }),
        update: async () => ({
          id: AGENT_ID,
          name: "Test Agent",
          slackId: "U123456",
          selfHosted: false,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          repos: [],
        }),
        delete: async () => ({
          id: AGENT_ID,
          name: "Test Agent",
          slackId: "U123456",
          selfHosted: false,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          repos: [],
        }),
      },
      agentEnv: {
        findMany: async () => [],
      },
      agentPlugin: {
        findMany: async () => [],
      },
      agentMember: {
        findMany: async () => [],
        findUnique: async () => null,
        create: async () => ({
          id: "m1",
          agentId: AGENT_ID,
          email: "member@example.com",
        }),
        deleteMany: async () => ({ count: 0 }),
      },
    },
    agentRuntimeCredentialService: makeFakeRuntimeCredentials(),
    agentSlackAppService: makeFakeSlackApps(),
    agentGitHubAppService: {
      getPrimary: async () => null,
      applyAppPatch: async () => null,
      create: async () => ({}) as never,
    },
    agentEnvService: {
      getByAgentId: async () => ({ env: { FOO: "bar" }, secretKeys: [] }),
      upsert: async () => {},
      patch: async () => {},
      deleteKey: async () => {},
      getConfigBundle: async () => null,
    },
    agentCronJobService: {
      list: async () => [MOCK_CRON],
      listWithRunSummary: async () => [
        { ...MOCK_CRON, lastRun: null, runCountToday: 0 },
      ],
      get: async () => MOCK_CRON,
      create: async () => MOCK_CRON,
      setEnabled: async () => MOCK_CRON,
      update: async () => MOCK_CRON,
      delete: async () => {},
      reconcileSystemCrons: async () => ({
        created: 0,
        updated: 0,
        deleted: 0,
      }),
    },
    agentToolService: {
      list: async () => [MOCK_TOOL],
      add: async () => MOCK_TOOL,
      toggle: async () => MOCK_TOOL,
      remove: async () => {},
    },
    agentTokenService: {
      listForAgent: async () => [MOCK_TOKEN],
      create: async () => ({ token: MOCK_TOKEN, rawToken: "sw_raw123456" }),
      revoke: async () => MOCK_TOKEN,
    },
    agentPluginService: {
      list: async () => [],
      add: async (agentId: string, name: string) => ({
        id: "p1",
        agentId,
        source: "custom",
        name,
        version: null,
        enabled: true,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      }),
      remove: async () => {},
    },
    agentMemberService: {
      listByEmail: async () => [],
      exists: async () => false,
      add: async () => ({
        id: "m1",
        agentId: AGENT_ID,
        email: "member@example.com",
        memberId: "member-1",
        createdAt: new Date(),
      }),
      remove: async () => {},
      listByAgentId: async () => [],
    },
    agentService: {
      runTransaction: async (fn) => fn(singleAccountTx()),
      listAll: async () => [
        {
          id: AGENT_ID,
          name: "Test Agent",
          slackId: "U123456",
          selfHosted: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        },
      ],
      listByIds: async () => [
        {
          id: AGENT_ID,
          name: "Test Agent",
          slackId: "U123456",
          selfHosted: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        },
      ],
      searchByName: async () => [
        {
          id: AGENT_ID,
          name: "Test Agent",
          slackId: "U123456",
          selfHosted: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        },
      ],
      listOptions: async () => [{ id: AGENT_ID, name: "Test Agent" }],
      create: async () => ({
        id: AGENT_ID,
        name: "Test Agent",
        slackId: "U123456",
        selfHosted: false,
        repos: [],
        reviewAuthorAllowlist: [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: false,
        specialty: "coding",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        missingRequiredEnv: [],
      }),
      delete: async () => {},
      getDetail: async () => ({
        id: AGENT_ID,
        name: "Test Agent",
        slackId: "U123456",
        selfHosted: false,
        specialty: "coding",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        repos: [],
        reviewAuthorAllowlist: [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: false,
        missingRequiredEnv: [],
      }),
      updateFields: async () => ({
        id: AGENT_ID,
        name: "Test Agent",
        slackId: "U123456",
        selfHosted: false,
        specialty: "coding",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        repos: [],
        reviewAuthorAllowlist: [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: false,
        missingRequiredEnv: [],
      }),
    },
    sessionSecret: SESSION_SECRET,
    googleClientId: GOOGLE_CLIENT_ID,
    googleClientSecret: GOOGLE_CLIENT_SECRET,
    adminAllowedEmails: ADMIN_ALLOWED_EMAILS,
    googleClient: makeGoogleClient(),
    oktaClientId: OKTA_CLIENT_ID,
    oktaClientSecret: OKTA_CLIENT_SECRET,
    oktaIssuer: OKTA_ISSUER,
    oktaClient: makeOktaClient(),
    oidcKeyCache: makeTestOidcKeyCache(),
    slackClient: { ...BASE_SLACK_CLIENT, ...slackClientOverride },
    githubAppClient: { ...BASE_GITHUB_APP_CLIENT, ...githubAppClientOverride },
    provisioner: {
      canProvision: false,
      provision: async () => ({
        resourceName: "r",
        secretName: "s",
        deploymentName: "d",
      }),
      deprovision: async () => {},
      reconcile: async () => ({
        recreated: [],
        migrated: [],
        noOwner: [],
        dryRun: false,
        updated: [],
        orphans: [],
        failed: [],
      }),
    },
    serviceIntegrations: [
      {
        name: "task-store",
        listTokensForAgent: async () => [],
        revokeToken: async () => {},
      },
    ],
    chatService: {
      listTokensForAgent: async () => [],
      revokeToken: async () => {},
      deleteThreadsForAgent: async () => ({ deleted: 0 }),
    },
    slack: {
      deleteApp: async () => {},
    },
    decrypt: (value: string) => value,
    appBaseUrl: "https://example.com",
    ...rest,
  };
}
