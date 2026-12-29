/**
 * admin/src/github-enterprise-api.ts
 * Admin and account-owner /github-enterprise API (GHE-1.3): configure the two optional
 * admin-level GitHub Apps ('installer' and 'lookup'), validate them, list the
 * enterprise's installable organizations, and install an agent's App on one.
 *
 * Isolation exception: this module (with github-enterprise-apps.ts and the
 * client files) is the only admin code that calls GitHub with App credentials.
 * No route here returns key material, and nothing here is reachable from the
 * agent config bundle, an agent-bearer route or env serialization (asserted by
 * github-enterprise-isolation.*.test.ts).
 *
 * The whole feature is optional: with no rows configured, GET /apps and
 * GET /orgs report an unconfigured status and nothing else happens.
 *
 * Auth: admin key or admin session (every other caller class gets 403).
 */

import { createPrivateKey } from "node:crypto";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import type { IsAdminSession } from "./admin-session.ts";
import type { AgentGitHubAppService } from "./agent-github-apps.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import type { AgentService } from "./agents.ts";
import {
  type AdminApiKey,
  type AdminAuthEnv,
  createAdminAuthFactory,
  createOwnerAwareAuthFactory,
  requireAccountConfigure,
} from "./api-auth.ts";
import { auditCallerLabel } from "./audit-context.ts";
import type { CallerScopeResolver } from "./caller-scope.ts";
import {
  ApiError,
  BadGatewayError,
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import type { GithubAccessPreviewFn } from "./github-access-preview.ts";
import { fetchAuthenticatedApp, fetchPublicApp } from "./github-app-api.ts";
import { INSTALLER_APP_NOT_CONFIGURED_REASON } from "./github-apps-capabilities.ts";
import {
  GITHUB_ENTERPRISE_APP_ROLES,
  type GitHubEnterpriseAppMetadata,
  type GitHubEnterpriseAppRole,
  type GitHubEnterpriseAppService,
} from "./github-enterprise-apps.ts";
import {
  type AppInstallation,
  GithubEnterpriseClient,
  GithubEnterpriseError,
  type GithubEnterpriseErrorKind,
} from "./github-enterprise-client.ts";
import { resolveValidation } from "./github-enterprise-warnings.ts";
import { GithubLookupClient } from "./github-lookup-client.ts";
import {
  type GithubLookupService,
  summarizeLookupSnapshots,
} from "./github-lookup-repositories.ts";
import type { GithubRefreshAction } from "./github-refresh-action.ts";
import type { GitHubRepoCacheService } from "./github-repo-cache.ts";
import {
  type AgentAppIdentity,
  findAgentInstallation,
  GITHUB_UNINSTALL_AUDIT_PLAN_HASH,
  planOrgUninstall,
  uninstallBlockReason,
} from "./github-uninstall.ts";
import {
  CLIENT_ID_RE,
  type InstallationAgentsPort,
  type InstallationAuditPort,
  SLUG_RE,
} from "./installation-ports.ts";
import { ErrorSchema } from "./openapi-schemas.ts";
import type { OpenWorkPort } from "./reconcile-open-work.ts";
import {
  blockRepoRemovalWork,
  previewRepoRemovalWork,
} from "./repo-removal-open-work.ts";
import { UserRepoAccessResolver } from "./user-repo-access-resolver.ts";

// ─── Deps ─────────────────────────────────────────────────────────────────────

export interface GithubEnterpriseApiDepsUninstall {
  agents: InstallationAgentsPort;
  audit: InstallationAuditPort;
  openWork?: OpenWorkPort;
}

export interface GithubEnterpriseApiDeps {
  appService: Pick<
    GitHubEnterpriseAppService,
    "list" | "get" | "save" | "delete" | "getPrivateKey" | "recordValidation"
  >;
  agentService: Pick<AgentService, "getSummary">;
  /**
   * The agent's GitHub Apps (AgentGitHubApp rows): install/uninstall resolve
   * the named App from it. The agent's primary App (the first row) backs the
   * org-list App lookup.
   */
  agentGitHubAppService: Pick<AgentGitHubAppService, "list">;
  sessionSecret: string;
  adminApiKeys?: Map<string, AdminApiKey>;
  /** Re-derives the session admin flag from the allow-list per request. */
  isAdminSession?: IsAdminSession;
  agentTokenService: Pick<AgentTokenService, "validate">;
  /**
   * Resolves a session caller's account and role. When set, the owner of an
   * account may use these routes for that account (browser session only); when
   * absent the routes stay admin-only.
   */
  callerScopeResolver?: CallerScopeResolver;
  /**
   * GLC-2.4: marks the GitHub cache stale. Backs POST /github-enterprise/refresh
   * and runs (best effort) after an App is saved or an agent App is installed.
   */
  refreshAction?: GithubRefreshAction;
  /**
   * GIS-1.5: what DELETE /orgs/{org}/install cleans up after the App is
   * uninstalled (the agent's repos, one audit row, open work). Without it the
   * route answers 503 and never uninstalls.
   */
  uninstall?: GithubEnterpriseApiDepsUninstall;
  /** Test seams; default to the real GitHub API. */
  fetchFn?: typeof fetch;
  apiBase?: string;
  now?: () => Date;
}

/** Permission each role's App must hold, and the levels that satisfy it. */
const REQUIRED_PERMISSION: Record<
  GitHubEnterpriseAppRole,
  { name: string; levels: readonly string[] }
> = {
  installer: {
    name: "enterprise_organization_installations",
    levels: ["write"],
  },
  lookup: { name: "metadata", levels: ["read", "write"] },
};

const ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

// ─── Schemas ──────────────────────────────────────────────────────────────────

const RoleSchema = z.enum(GITHUB_ENTERPRISE_APP_ROLES);

const RoleParamSchema = z.object({
  role: RoleSchema.openapi({
    param: { name: "role", in: "path" },
    example: "installer",
  }),
});

const OrgParamSchema = z.object({
  org: z
    .string()
    .regex(ORG_RE)
    .openapi({ param: { name: "org", in: "path" }, example: "example-org" }),
});

const AccountQuerySchema = z.object({
  accountId: z
    .string()
    .min(1)
    .optional()
    .openapi({
      param: { name: "accountId", in: "query" },
      description:
        "Account whose App pair to read/write. Apps are per account with no deployment-wide pair: without it reads find nothing and writes are refused (422).",
    }),
});

const AppMetadataSchema = z
  .object({
    accountId: z.string().nullable().optional().openapi({
      description: "The owning account. Apps are per account.",
    }),
    role: z.string().openapi({ example: "installer" }),
    appId: z.string().openapi({ example: "12345" }),
    slug: z.string().openapi({ example: "example-installer" }),
    enterpriseSlug: z.string().nullable().openapi({ example: "acme" }),
    keySet: z.boolean().openapi({
      description:
        "True when a private key is stored. The key is never returned.",
    }),
    lastValidationStatus: z.string().nullable().openapi({ example: "valid" }),
    lastValidatedAt: z.string().nullable(),
    lastValidationError: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("GithubEnterpriseApp");

const StatusSchema = z
  .object({
    configured: z.boolean(),
    installer: AppMetadataSchema.nullable(),
    lookup: AppMetadataSchema.nullable(),
  })
  .openapi("GithubEnterpriseStatus");

const PutAppBodySchema = z
  .object({
    appId: z.string().regex(/^\d+$/).openapi({ example: "12345" }),
    slug: z.string().regex(SLUG_RE).openapi({ example: "example-installer" }),
    enterpriseSlug: z.string().regex(SLUG_RE).nullish().openapi({
      description: "Required for the installer role.",
      example: "acme",
    }),
    privateKey: z.string().min(1).openapi({
      description:
        "PEM private key. Write-only: encrypted at rest, never returned.",
    }),
  })
  .openapi("PutGithubEnterpriseAppBody");

const ValidateResultSchema = z
  .object({
    role: z.string(),
    ok: z.boolean(),
    status: z.enum(["valid", "missing_permission", "error"]),
    requiredPermission: z.string(),
    grantedPermissions: z.record(z.string(), z.string()),
    error: z.string().nullable(),
    warnings: z.array(z.string()).optional().openapi({
      description:
        "Advisory, non-failing notes (e.g. missing optional permissions). Never change `ok`.",
    }),
    app: AppMetadataSchema.nullable(),
  })
  .openapi("GithubEnterpriseValidateResult");

const OrgsQuerySchema = AccountQuerySchema.extend({
  agentId: z
    .string()
    .min(1)
    .optional()
    .openapi({ param: { name: "agentId", in: "query" } }),
  appId: z
    .string()
    .min(1)
    .optional()
    .openapi({
      param: { name: "appId", in: "query" },
      example: "12345",
      description:
        "Which of the agent's GitHub Apps to report installed state for (App id or row id). Required with agentId when the agent has more than one App.",
    }),
});

const OrgsResultSchema = z
  .object({
    configured: z.boolean(),
    agentAppSlug: z.string().nullable().optional(),
    agentAppReason: z.string().nullable().optional().openapi({
      description:
        "Why the agent's App cannot be installed through the enterprise API (private App with no stored client id, or no App at all). Null when it can; present only with agentId.",
    }),
    orgs: z.array(
      z.object({
        id: z.number(),
        login: z.string(),
        lookupAppInstalled: z
          .boolean()
          .nullable()
          .openapi({ description: "Null when no lookup App is configured." }),
        agentAppInstalled: z.boolean().nullable().openapi({
          description: "Null when no agentId (or no slug) was given.",
        }),
      }),
    ),
  })
  .openapi("GithubEnterpriseOrgs");

const InstallBodySchema = z
  .object({
    agentId: z.string().min(1).openapi({ example: "agent-id" }),
    appId: z.string().min(1).optional().openapi({
      example: "12345",
      description:
        "Which of the agent's GitHub Apps to install: the App's numeric id (or its AgentGitHubApp row id). Required when the agent has more than one App; defaults to the only App otherwise.",
    }),
    repositorySelection: z.enum(["all", "selected", "none"]).default("all"),
    repositories: z
      .array(z.string().min(1))
      .max(50, "at most 50 repositories can be selected")
      .optional(),
  })
  .openapi("GithubEnterpriseInstallBody");

const InstallResultSchema = z
  .object({
    org: z.string(),
    created: z
      .boolean()
      .openapi({ description: "False when the App was already installed." }),
    installation: z.object({
      id: z.number(),
      appSlug: z.string(),
      accountLogin: z.string(),
      repositorySelection: z.enum(["all", "selected", "none"]),
    }),
  })
  .openapi("GithubEnterpriseInstallResult");

const UninstallQuerySchema = AccountQuerySchema.extend({
  agentId: z
    .string()
    .min(1)
    .openapi({ param: { name: "agentId", in: "query" }, example: "agent-id" }),
  appId: z
    .string()
    .min(1)
    .optional()
    .openapi({
      param: { name: "appId", in: "query" },
      example: "12345",
      description:
        "Which of the agent's GitHub Apps to uninstall: the App's numeric id (or its AgentGitHubApp row id). Required when the agent has more than one App; defaults to the only App otherwise.",
    }),
  preview: z
    .enum(["true", "false"])
    .optional()
    .openapi({
      param: { name: "preview", in: "query" },
      description:
        "true: list the repos and open work an uninstall would affect and change nothing.",
    }),
  confirmRemovals: z
    .enum(["true", "false"])
    .optional()
    .openapi({
      param: { name: "confirmRemovals", in: "query" },
      description: "Required when more than 10 agent repos would be removed.",
    }),
});

const UninstallResultSchema = z
  .object({
    status: z.enum(["preview", "uninstalled"]),
    org: z.string(),
    installationId: z.number(),
    repos: z.array(z.string()).openapi({
      description: "The agent's repos in the org, removed from the agent.",
    }),
    openWork: z.array(
      z.object({
        id: z.string(),
        repo: z.string(),
        title: z.string().optional(),
      }),
    ),
    warnings: z.array(z.string()),
    auditId: z.string().optional(),
  })
  .openapi("GithubEnterpriseUninstallResult");

// ─── Routes ───────────────────────────────────────────────────────────────────

const jsonError = { content: { "application/json": { schema: ErrorSchema } } };
const errorResponses = {
  401: { description: "Unauthorized", ...jsonError },
  403: { description: "Forbidden (non-admin caller)", ...jsonError },
};
const upstreamErrors = {
  404: { description: "Not found (or not found at GitHub)", ...jsonError },
  422: { description: "Refused or rejected by GitHub", ...jsonError },
  424: {
    description: "GitHub refused the configured App credentials or permission",
    ...jsonError,
  },
  429: { description: "GitHub rate limit", ...jsonError },
  502: {
    description: "GitHub unavailable or returned an unexpected response",
    ...jsonError,
  },
  504: { description: "GitHub unreachable", ...jsonError },
};
const tags = ["github-enterprise"];

const statusRoute = createRoute({
  method: "get",
  path: "/github-enterprise/apps",
  tags,
  summary: "GitHub Enterprise App status",
  description:
    "Admin, or the owner of the account (browser session). Metadata and key-set flag per role; never the key. Returns configured=false with null roles when nothing is set.",
  request: { query: AccountQuerySchema },
  responses: {
    200: {
      description: "Status",
      content: { "application/json": { schema: StatusSchema } },
    },
    ...errorResponses,
  },
});

const putRoute = createRoute({
  method: "put",
  path: "/github-enterprise/apps/{role}",
  tags,
  summary: "Create or replace the App for a role",
  description:
    "Admin, or the owner of the account (browser session). Stores the App id, slug, enterprise slug (installer) and the encrypted private key, and resets validation state. 422 when SHIPWRIGHT_ENCRYPTION_KEY is not configured.",
  request: {
    params: RoleParamSchema,
    query: AccountQuerySchema,
    body: { content: { "application/json": { schema: PutAppBodySchema } } },
  },
  responses: {
    200: {
      description: "Saved (metadata only)",
      content: { "application/json": { schema: AppMetadataSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    422: {
      description: "Invalid key, or encryption unavailable",
      ...jsonError,
    },
    ...errorResponses,
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/github-enterprise/apps/{role}",
  tags,
  summary: "Remove the App for a role",
  description:
    "Admin, or the owner of the account (browser session). No-op when the role is not configured.",
  request: { params: RoleParamSchema, query: AccountQuerySchema },
  responses: {
    204: { description: "Removed" },
    ...errorResponses,
  },
});

const validateRoute = createRoute({
  method: "post",
  path: "/github-enterprise/apps/{role}/validate",
  tags,
  summary: "Validate the App for a role",
  description:
    "Admin, or the owner of the account (browser session). Authenticates as the App and checks the required permission (installer: enterprise_organization_installations write; lookup: metadata read). The outcome is persisted and returned; GitHub failures are reported as status=error with a generic message.",
  request: { params: RoleParamSchema, query: AccountQuerySchema },
  responses: {
    200: {
      description: "Validation outcome",
      content: { "application/json": { schema: ValidateResultSchema } },
    },
    404: { description: "Role not configured", ...jsonError },
    ...errorResponses,
  },
});

const orgsRoute = createRoute({
  method: "get",
  path: "/github-enterprise/orgs",
  tags,
  summary: "List installable organizations",
  description:
    "Admin, or the owner of the account (browser session). Lists the enterprise's installable organizations, whether each has the lookup App installed, and (with agentId) whether each has that agent's App installed. Returns configured=false and no orgs when the installer App is not set.",
  request: { query: OrgsQuerySchema },
  responses: {
    200: {
      description: "Organizations",
      content: { "application/json": { schema: OrgsResultSchema } },
    },
    ...upstreamErrors,
    ...errorResponses,
  },
});

const refreshRoute = createRoute({
  method: "post",
  path: "/github-enterprise/refresh",
  tags,
  summary: "Request a refresh of the GitHub cache",
  description:
    "Admin, or the owner of the account (browser session). Marks the cached GitHub repo lists stale and clears retry waits so the background refresher works them next, then returns at once. It makes no GitHub call and does not wait for the refresher; reload the page to see progress. The refresher still honours its per-org lease and rate-limit window.",
  responses: {
    202: {
      description: "Refresh requested",
      content: {
        "application/json": {
          schema: z.object({
            status: z.literal("accepted"),
            snapshots: z.number().int(),
            accessPairs: z.number().int(),
          }),
        },
      },
    },
    503: { description: "Refresh is not available", ...jsonError },
    ...errorResponses,
  },
});

const installRoute = createRoute({
  method: "post",
  path: "/github-enterprise/orgs/{org}/install",
  tags,
  summary: "Install an agent's App on an organization",
  description:
    "Admin, or the owner of the account (browser session). The App is chosen with `appId` (required, 422, when the agent has more than one App; 404 when the agent has no such App). Uses the App's stored client id when set; otherwise resolves the stored slug and looks the App up through the public GET /apps/{slug} to get its client id. Installs it on the org with the installer App. 422 for an agent with neither a stored client id nor a slug, and for a private App (not visible to the public lookup) with no stored client id; 409 when the installer App is not configured.",
  request: {
    params: OrgParamSchema,
    query: AccountQuerySchema,
    body: { content: { "application/json": { schema: InstallBodySchema } } },
  },
  responses: {
    200: {
      description: "Installed (or already installed)",
      content: { "application/json": { schema: InstallResultSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    409: { description: "Installer App not configured", ...jsonError },
    ...upstreamErrors,
    ...errorResponses,
  },
});

const uninstallRoute = createRoute({
  method: "delete",
  path: "/github-enterprise/orgs/{org}/install",
  tags,
  summary: "Uninstall an agent's App from an organization",
  description:
    "Admin, or the owner of the account (browser session). Finds the named App's installation on the org (`appId` is required when the agent has several Apps; the agent's other Apps' installations are untouched; matched by client id, slug or app id) and deletes it with the installer App, removes that org's repos from the agent's repos, blocks the agent's open tasks and PRs on them (both skipped when another App of the agent is still installed on the org) through the open-work port (a port failure is a warning) and writes one audit row (uninstall:org). `preview=true` lists the repos and open work that would be affected and changes nothing. 404 when the App is not installed on the org; 422 when more than 10 repos would be removed without `confirmRemovals=true`; 502 (with a failed audit row) when GitHub refuses.",
  request: { params: OrgParamSchema, query: UninstallQuerySchema },
  responses: {
    200: {
      description: "Uninstalled, or the preview",
      content: { "application/json": { schema: UninstallResultSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    409: { description: "Installer App not configured", ...jsonError },
    503: { description: "Uninstall is not available", ...jsonError },
    ...upstreamErrors,
    ...errorResponses,
  },
});

// ─── Error mapping ────────────────────────────────────────────────────────────

interface Mapped {
  status: 404 | 422 | 424 | 429 | 502 | 504;
  message: string;
}

/**
 * Distinct, non-leaky mapping of client failures. Never forwards GitHub's
 * message text or the client's (redacted) message.
 */
export function mapEnterpriseFailure(kind: GithubEnterpriseErrorKind): Mapped {
  switch (kind) {
    case "unauthorized":
      return {
        status: 424,
        message:
          "GitHub rejected the configured App credentials; re-validate the App and re-save its private key.",
      };
    case "permission":
      return {
        status: 424,
        message:
          "GitHub denied the request: the App lacks the required permission or is not installed on the enterprise.",
      };
    case "not_found":
      return {
        status: 404,
        message:
          "GitHub could not find the enterprise, organization or App for this request.",
      };
    case "validation":
      return {
        status: 422,
        message: "GitHub rejected the request as invalid.",
      };
    case "rate_limit":
      return {
        status: 429,
        message: "GitHub rate limit reached; retry later.",
      };
    case "server":
      return {
        status: 502,
        message: "GitHub is unavailable (server error); retry later.",
      };
    case "network":
      return { status: 504, message: "GitHub could not be reached." };
    default:
      return {
        status: 502,
        message: "GitHub returned an unexpected response.",
      };
  }
}

function serializeApp(m: GitHubEnterpriseAppMetadata) {
  return {
    accountId: m.accountId ?? null,
    role: m.role,
    appId: m.appId,
    slug: m.slug,
    enterpriseSlug: m.enterpriseSlug,
    keySet: m.keySet,
    lastValidationStatus: m.lastValidationStatus,
    lastValidatedAt: m.lastValidatedAt?.toISOString() ?? null,
    lastValidationError: m.lastValidationError,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString(),
  };
}

// ─── Access preview (GHE-2.4) ─────────────────────────────────────────────────

/**
 * Live access resolver used by the installation-repos service and Sync. Unconfigured (the lookup App, or its
 * key, missing) returns before any GitHub
 * call. A GitHub failure while listing orgs is rethrown as a 502 carrying only
 * the mapped, non-leaky message.
 */
export function createGithubAccessPreview(
  deps: Pick<
    GithubEnterpriseApiDeps,
    "appService" | "fetchFn" | "apiBase" | "now"
  >,
): GithubAccessPreviewFn {
  return async (username, accountId) => {
    const [installer, lookup] = await Promise.all([
      deps.appService.get("installer", accountId),
      deps.appService.get("lookup", accountId),
    ]);
    if (!lookup) return { status: "unconfigured" };
    const [installerKey, lookupKey] = await Promise.all([
      installer ? deps.appService.getPrivateKey("installer", accountId) : null,
      deps.appService.getPrivateKey("lookup", accountId),
    ]);
    if (!lookupKey) return { status: "unconfigured" };

    const common = {
      apiBase: deps.apiBase,
      fetchFn: deps.fetchFn,
      now: deps.now,
    };
    const lookupClient = new GithubLookupClient({
      appId: lookup.appId,
      privateKey: lookupKey,
      ...common,
    });
    // The installer only widens the org list; without a usable one (no key or
    // enterprise slug) the lookup App's own installations are the org source.
    const installerClient =
      installer?.enterpriseSlug && installerKey
        ? new GithubEnterpriseClient({
            appId: installer.appId,
            enterprise: installer.enterpriseSlug,
            privateKey: installerKey,
            ...common,
          })
        : undefined;
    const resolver = new UserRepoAccessResolver({
      installer: installerClient,
      lookupInstallations: lookupClient,
      lookup: lookupClient,
      now: deps.now,
    });
    try {
      const access = await resolver.resolve(username);
      return { status: access.outcome, access };
    } catch (err) {
      if (err instanceof GithubEnterpriseError) {
        throw new BadGatewayError(mapEnterpriseFailure(err.kind).message);
      }
      // Anything else (e.g. JWT signing): generic, no detail.
      throw new BadGatewayError("GitHub access could not be resolved.");
    }
  };
}

/** Backs AdminPlatformServices.githubLookup: reads the repo cache, never GitHub. */
export function createGithubLookupService(
  deps: Pick<GithubEnterpriseApiDeps, "appService" | "now"> & {
    cache: Pick<GitHubRepoCacheService, "listLookupSnapshots">;
    /** Age past which a completed crawl reads as stale. */
    ttlMs?: number;
  },
): GithubLookupService {
  return {
    async listRepositories(accountId) {
      // Apps are per account: without one there is no lookup App and no data.
      if (!accountId) return { configured: false, repos: [] };
      const [installer, lookup] = await Promise.all([
        deps.appService.get("installer", accountId),
        deps.appService.get("lookup", accountId),
      ]);
      if (!lookup) return { configured: false, repos: [] };
      const [lookupKey, installerKey] = await Promise.all([
        deps.appService.getPrivateKey("lookup", accountId),
        installer?.enterpriseSlug
          ? deps.appService.getPrivateKey("installer", accountId)
          : null,
      ]);
      if (!lookupKey || (installer?.enterpriseSlug && !installerKey)) {
        return { configured: false, repos: [] };
      }
      const snapshots = await deps.cache.listLookupSnapshots(
        [accountId],
        lookup.appId,
      );
      return summarizeLookupSnapshots(
        snapshots,
        (deps.now ?? (() => new Date()))(),
        deps.ttlMs,
      );
    },
  };
}

// ─── App ──────────────────────────────────────────────────────────────────────

export function createGithubEnterpriseApp(
  deps: GithubEnterpriseApiDeps,
): OpenAPIHono<AdminAuthEnv> {
  const { appService } = deps;

  const app = new OpenAPIHono<AdminAuthEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        const message = result.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join(", ");
        return c.json({ error: message }, 400);
      }
    },
  });

  app.onError((err, c) => {
    if (err instanceof GithubEnterpriseError) {
      const mapped = mapEnterpriseFailure(err.kind);
      if (mapped.status === 429 && err.retryAfterSeconds) {
        c.header("Retry-After", String(Math.ceil(err.retryAfterSeconds)));
      }
      return c.json({ error: mapped.message }, mapped.status);
    }
    if (err instanceof ApiError) {
      // ApiError messages are authored in this repo and never carry key material.
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 409 | 422 | 500,
      );
    }
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message }, err.status as 400 | 415);
    }
    // Deliberately log only the class: an unexpected error must not echo key material.
    console.error(
      "[github-enterprise-api] unhandled error:",
      err instanceof Error ? err.name : typeof err,
    );
    return c.json({ error: "Internal server error" }, 500);
  });

  const authCommon = {
    sessionSecret: deps.sessionSecret,
    agentTokenService: deps.agentTokenService,
    adminApiKeys: deps.adminApiKeys,
    isAdminSession: deps.isAdminSession,
  };
  app.use(
    "/github-enterprise/*",
    deps.callerScopeResolver
      ? createOwnerAwareAuthFactory(authCommon)({
          callerScopeResolver: deps.callerScopeResolver,
        })
      : createAdminAuthFactory(authCommon)(),
  );

  /**
   * The account a request acts on. Admins act on the `accountId` query value
   * (undefined reads nothing and refuses writes, as before). An owner acts on
   * their own account: it is the default when the query omits it, and naming
   * any other account is 403. The deployment-wide fallback has no account, so
   * it is unreachable for owners.
   */
  const accountFor = (
    c: { get: (k: "isAdmin" | "ownedAccountId") => unknown },
    requested: string | undefined,
  ): string | undefined => {
    if (c.get("isAdmin") === true) return requested;
    const owned = c.get("ownedAccountId");
    const target =
      requested ?? (typeof owned === "string" && owned ? owned : undefined);
    requireAccountConfigure(c, target);
    return target;
  };

  const clientFor = async (
    meta: GitHubEnterpriseAppMetadata,
    accountId: string | undefined,
  ): Promise<GithubEnterpriseClient> => {
    const privateKey = await appService.getPrivateKey(
      meta.role as GitHubEnterpriseAppRole,
      accountId,
    );
    if (!privateKey || !meta.enterpriseSlug) {
      throw new UnprocessableEntityError(
        "the installer App is missing its key or enterprise slug; re-save it",
      );
    }
    return new GithubEnterpriseClient({
      appId: meta.appId,
      enterprise: meta.enterpriseSlug,
      privateKey,
      apiBase: deps.apiBase,
      fetchFn: deps.fetchFn,
      now: deps.now,
    });
  };

  /** Public-lookup client id; reason is set when the App is private (404). */
  const publicClientId = async (
    slug: string,
  ): Promise<{ clientId: string | null; privateApp: boolean }> => {
    try {
      const app = await fetchPublicApp(slug, {
        apiBase: deps.apiBase,
        fetchFn: deps.fetchFn,
      });
      return { clientId: app.clientId, privateApp: false };
    } catch (err) {
      if (err instanceof GithubEnterpriseError && err.kind === "not_found") {
        return { clientId: null, privateApp: true };
      }
      throw err;
    }
  };

  /**
   * The agent's App to install/uninstall: the named App (appId or row id), the
   * only App when none is named, 422 when several exist and none is named,
   * 404 when the name matches none. An agent without Apps resolves to an
   * empty App (no slug or client id). `others` are the agent's remaining Apps.
   * A non-admin caller only reaches agents in the account it acts on
   * (`accountId`); another account's agent is 404, as if it did not exist.
   */
  const resolveAgentApp = async (
    c: { get: (k: "isAdmin") => unknown },
    accountId: string | undefined,
    agentId: string,
    appId: string | undefined,
  ): Promise<{
    slug: string | null;
    invalid: boolean;
    clientId: string | null;
    appId: number | null;
    others: AgentAppIdentity[];
  }> => {
    const summary = await deps.agentService.getSummary(agentId);
    if (
      !summary ||
      (c.get("isAdmin") !== true &&
        (!accountId || summary.accountId !== accountId))
    ) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    const rows = await deps.agentGitHubAppService.list(agentId);
    if (rows.length === 0) {
      if (appId !== undefined) {
        throw new NotFoundError(`agent ${agentId} has no App ${appId}`);
      }
      return {
        slug: null,
        invalid: false,
        clientId: null,
        appId: null,
        others: [],
      };
    }
    let chosen: (typeof rows)[number] | undefined;
    if (appId === undefined) {
      if (rows.length > 1) {
        throw new UnprocessableEntityError(
          `the agent has ${rows.length} GitHub Apps; pass appId to choose one`,
        );
      }
      chosen = rows[0];
    } else {
      chosen = rows.find((r) => r.appId === appId || r.id === appId);
      if (!chosen) {
        throw new NotFoundError(`agent ${agentId} has no App ${appId}`);
      }
    }
    const row = chosen as (typeof rows)[number];
    const numeric = Number(row.appId);
    const slug = row.slug;
    return {
      slug: slug && SLUG_RE.test(slug) ? slug : null,
      invalid: Boolean(slug) && !SLUG_RE.test(slug as string),
      clientId:
        row.clientId && CLIENT_ID_RE.test(row.clientId) ? row.clientId : null,
      appId: Number.isInteger(numeric) && numeric > 0 ? numeric : null,
      others: rows
        .filter((r) => r !== row)
        .map((r) => ({
          clientId: r.clientId,
          slug: r.slug,
          appId: Number(r.appId) || null,
        })),
    };
  };

  const privateAppMessage = (slug: string) =>
    `the agent's App '${slug}' is private (not visible to the public lookup) and cannot be installed through the enterprise API; store its client id on the agent app`;

  app.openapi(statusRoute, async (c) => {
    const accountId = accountFor(c, c.req.valid("query").accountId);
    const rows = await appService.list(accountId);
    const byRole = (role: string) => {
      const r = rows.find((x) => x.role === role);
      return r ? serializeApp(r) : null;
    };
    return c.json(
      {
        configured: rows.length > 0,
        installer: byRole("installer"),
        lookup: byRole("lookup"),
      },
      200,
    );
  });

  app.openapi(putRoute, async (c) => {
    const { role } = c.req.valid("param");
    const accountId = accountFor(c, c.req.valid("query").accountId);
    const body = c.req.valid("json");
    if (role === "installer" && !body.enterpriseSlug) {
      throw new UnprocessableEntityError(
        "enterpriseSlug is required for the installer role",
      );
    }
    try {
      createPrivateKey(body.privateKey);
    } catch {
      // Never echo the submitted value.
      throw new UnprocessableEntityError(
        "privateKey is not a valid PEM private key",
      );
    }
    const saved = await appService.save({
      accountId,
      role,
      appId: body.appId,
      slug: body.slug,
      enterpriseSlug: body.enterpriseSlug ?? null,
      privateKey: body.privateKey,
    });
    await markStaleQuietly();
    return c.json(serializeApp(saved), 200);
  });

  /** Best effort: a failed mark never fails the App change that caused it. */
  const markStaleQuietly = async () => {
    try {
      await deps.refreshAction?.requestRefresh();
    } catch (err) {
      console.error("[github-enterprise] cache refresh mark failed:", err);
    }
  };

  app.openapi(refreshRoute, async (c) => {
    accountFor(c, undefined);
    if (!deps.refreshAction) {
      return c.json({ error: "GitHub cache refresh is not available" }, 503);
    }
    const res = await deps.refreshAction.requestRefresh();
    return c.json({ status: "accepted" as const, ...res }, 202);
  });

  app.openapi(deleteRoute, async (c) => {
    const accountId = accountFor(c, c.req.valid("query").accountId);
    await appService.delete(c.req.valid("param").role, accountId);
    return c.body(null, 204);
  });

  app.openapi(validateRoute, async (c) => {
    const { role } = c.req.valid("param");
    const accountId = accountFor(c, c.req.valid("query").accountId);
    const meta = await appService.get(role, accountId);
    if (!meta) throw new NotFoundError(`no '${role}' App is configured`);
    const privateKey = await appService.getPrivateKey(role, accountId);
    if (!privateKey) throw new NotFoundError(`no '${role}' App is configured`);

    const required = REQUIRED_PERMISSION[role];
    let granted: Record<string, string> = {};
    let status: "valid" | "missing_permission" | "error";
    let error: string | null = null;
    let warnings: string[] = [];
    try {
      if (role === "installer") {
        if (!meta.enterpriseSlug) {
          throw new UnprocessableEntityError(
            "the installer App has no enterprise slug; re-save it",
          );
        }
        const client = new GithubEnterpriseClient({
          appId: meta.appId,
          enterprise: meta.enterpriseSlug,
          privateKey,
          apiBase: deps.apiBase,
          fetchFn: deps.fetchFn,
          now: deps.now,
        });
        granted = (await client.getInstallationToken()).permissions ?? {};
      } else {
        granted = (
          await fetchAuthenticatedApp({
            appId: meta.appId,
            privateKey,
            apiBase: deps.apiBase,
            fetchFn: deps.fetchFn,
            now: deps.now,
          })
        ).permissions;
      }
      const resolved = resolveValidation(role, required, granted);
      status = resolved.status;
      error = resolved.error;
      warnings = resolved.warnings;
    } catch (err) {
      status = "error";
      if (
        err instanceof GithubEnterpriseError &&
        err.kind === "not_found" &&
        err.step === "installation_lookup"
      ) {
        error = `the App is not installed on enterprise ${meta.enterpriseSlug}, or the enterprise slug is wrong`;
      } else if (err instanceof GithubEnterpriseError) {
        error = mapEnterpriseFailure(err.kind).message;
      } else if (err instanceof ApiError) {
        error = err.message;
      } else {
        // JWT signing failure and anything else: generic, no detail.
        error = "the stored private key could not be used to sign a request";
      }
    }

    // Record against the row that was validated (the account's own row).
    await appService.recordValidation(
      role,
      { status, error },
      meta.accountId ?? null,
    );
    const updated = await appService.get(role, accountId);
    return c.json(
      {
        role,
        ok: status === "valid",
        status,
        requiredPermission: required.name,
        grantedPermissions: granted,
        error,
        warnings,
        app: updated ? serializeApp(updated) : null,
      },
      200,
    );
  });

  app.openapi(orgsRoute, async (c) => {
    const { agentId, appId } = c.req.valid("query");
    const accountId = accountFor(c, c.req.valid("query").accountId);
    const installer = await appService.get("installer", accountId);
    if (!installer) return c.json({ configured: false, orgs: [] }, 200);

    let agentAppSlug: string | null = null;
    let agentAppReason: string | null = null;
    if (agentId) {
      const agent = await resolveAgentApp(c, accountId, agentId, appId);
      agentAppSlug = agent.slug;
      if (!agent.clientId) {
        if (!agent.slug) {
          agentAppReason =
            "the agent has no GitHub App slug or client id; it has no GitHub App to install";
        } else {
          try {
            if ((await publicClientId(agent.slug)).privateApp) {
              agentAppReason = privateAppMessage(agent.slug);
            }
          } catch {
            // The reason is advisory; a lookup failure must not fail the listing.
          }
        }
      }
    }
    const lookup = await appService.get("lookup", accountId);

    const client = await clientFor(installer, accountId);
    const orgs = await client.listInstallableOrganizations();
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const needInstallations = lookup !== null || agentAppSlug !== null;

    const result = [];
    for (const o of orgs) {
      let installs: AppInstallation[] = [];
      if (needInstallations)
        installs = await client.listOrgInstallations(o.login);
      result.push({
        id: o.id,
        login: o.login,
        lookupAppInstalled: lookup
          ? installs.some((i) => same(i.appSlug, lookup.slug))
          : null,
        agentAppInstalled: agentAppSlug
          ? installs.some((i) => same(i.appSlug, agentAppSlug as string))
          : null,
      });
    }
    return c.json(
      {
        configured: true,
        ...(agentId ? { agentAppSlug, agentAppReason } : {}),
        orgs: result,
      },
      200,
    );
  });

  app.openapi(installRoute, async (c) => {
    const { org } = c.req.valid("param");
    const body = c.req.valid("json");
    const accountId = accountFor(c, c.req.valid("query").accountId);

    if (
      body.repositorySelection === "selected" &&
      (body.repositories ?? []).length === 0
    ) {
      return c.json(
        {
          error:
            "repositories: select at least one repository when repositorySelection is selected",
        },
        400,
      );
    }

    const installer = await appService.get("installer", accountId);
    if (!installer) {
      throw new ConflictError(INSTALLER_APP_NOT_CONFIGURED_REASON);
    }
    const agent = await resolveAgentApp(c, accountId, body.agentId, body.appId);
    let clientId = agent.clientId;
    if (!clientId) {
      if (agent.invalid) {
        throw new UnprocessableEntityError(
          "the agent's stored GitHub App slug is not a valid GitHub App slug",
        );
      }
      if (!agent.slug) {
        throw new UnprocessableEntityError(
          "the agent has no GitHub App slug or client id; it has no GitHub App to install",
        );
      }
      const lookedUp = await publicClientId(agent.slug);
      if (lookedUp.privateApp) {
        throw new UnprocessableEntityError(privateAppMessage(agent.slug));
      }
      clientId = lookedUp.clientId;
      if (!clientId) {
        throw new UnprocessableEntityError(
          `the agent's App '${agent.slug}' did not expose a client id and cannot be installed`,
        );
      }
    }

    const client = await clientFor(installer, accountId);
    const res = await client.installOnOrg(org, {
      clientId,
      repositorySelection: body.repositorySelection,
      ...(body.repositories ? { repositories: body.repositories } : {}),
    });
    await markStaleQuietly();
    return c.json(
      {
        org,
        created: res.created,
        installation: {
          id: res.installation.id,
          appSlug: res.installation.appSlug,
          accountLogin: res.installation.accountLogin,
          repositorySelection: res.installation.repositorySelection,
        },
      },
      200,
    );
  });

  app.openapi(uninstallRoute, async (c) => {
    const { org } = c.req.valid("param");
    const query = c.req.valid("query");
    const { agentId } = query;
    const accountId = accountFor(c, query.accountId);
    const port = deps.uninstall;
    if (!port) {
      return c.json({ error: "App uninstall is not available" }, 503);
    }

    const installer = await appService.get("installer", accountId);
    if (!installer) {
      throw new ConflictError(INSTALLER_APP_NOT_CONFIGURED_REASON);
    }
    const agent = await resolveAgentApp(c, accountId, agentId, query.appId);
    const record = await port.agents.get(agentId);
    if (!record) throw new NotFoundError(`agent ${agentId} not found`);

    const client = await clientFor(installer, accountId);
    const orgInstalls = await client.listOrgInstallations(org);
    const installation = findAgentInstallation(orgInstalls, {
      clientId: agent.clientId,
      slug: agent.slug,
      appId: agent.appId,
    });
    if (!installation) {
      throw new NotFoundError(`the agent's App is not installed on org ${org}`);
    }

    // Only the named App's installation is deleted. The agent's repos are
    // shared across its Apps and the helpers here cannot tell which repos a
    // sibling App covers, so when another App of the agent is still installed
    // on this org the repo list and open work are left alone (a warning says
    // so) rather than dropping repos that sibling still serves. Limitation:
    // the repos are not narrowed to the ones only the removed App covered.
    const siblingInstalled = agent.others.some((o) =>
      orgInstalls.some(
        (i) =>
          i.id !== installation.id &&
          findAgentInstallation([i], o) !== undefined,
      ),
    );
    const plan = planOrgUninstall({
      org,
      agentRepos: siblingInstalled ? [] : record.repos,
    });
    const siblingWarning = siblingInstalled
      ? [
          `another App of the agent is still installed on org ${org}; the agent's repos and open work there were kept`,
        ]
      : [];
    const work = await previewRepoRemovalWork(
      port.openWork,
      agentId,
      plan.repos,
    );
    const base = {
      org,
      installationId: installation.id,
      repos: plan.repos,
      openWork: work.openWork,
    };
    if (query.preview === "true") {
      return c.json(
        {
          status: "preview" as const,
          ...base,
          warnings: [...siblingWarning, ...work.warnings],
        },
        200,
      );
    }
    if (plan.needsConfirm && query.confirmRemovals !== "true") {
      throw new UnprocessableEntityError(
        `${plan.repos.length} repos would be removed; resend with confirmRemovals=true to apply`,
      );
    }

    const writeAudit = (error?: string) =>
      port.audit.write({
        agentId,
        caller: auditCallerLabel(c),
        planHash: GITHUB_UNINSTALL_AUDIT_PLAN_HASH,
        diff: {
          installationAdds: [],
          installationRemoves: error === undefined ? plan.repos : [],
          configAdds: [],
          configRemoves: [],
        },
        result:
          error === undefined
            ? { status: "applied" }
            : { status: "failed", error },
      });

    try {
      await client.uninstallFromOrg(org, installation.id);
    } catch (err) {
      const reason =
        err instanceof GithubEnterpriseError
          ? mapEnterpriseFailure(err.kind).message
          : "GitHub uninstall failed";
      const auditId = await writeAudit(reason);
      throw new BadGatewayError(
        `GitHub refused the uninstall: ${reason} Audit ${auditId} records the failure.`,
      );
    }

    // GitHub has uninstalled; a cleanup failure is audited and reported, never hidden.
    let cleanupError: string | undefined;
    try {
      if (plan.repos.length > 0) {
        const drop = new Set(plan.repos);
        await port.agents.setRepos(
          agentId,
          record.repos.filter((r) => !drop.has(r)),
        );
      }
    } catch (err) {
      cleanupError = errorMessage(err);
    }
    const auditId = await writeAudit(cleanupError);
    if (cleanupError !== undefined) {
      throw new BadGatewayError(
        `the App was uninstalled but the agent's repos could not be updated; audit ${auditId} records the failure`,
      );
    }
    const warnings = [
      ...siblingWarning,
      ...work.warnings,
      ...(await blockRepoRemovalWork(
        port.openWork,
        agentId,
        plan.repos,
        uninstallBlockReason,
      )),
    ];
    await markStaleQuietly();
    return c.json(
      { status: "uninstalled" as const, ...base, warnings, auditId },
      200,
    );
  });

  return app;
}
