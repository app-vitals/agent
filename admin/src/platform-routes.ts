/**
 * admin/src/platform-routes.ts
 * The single place the platform admin APIs are mounted on a root app.
 *
 * startAdmin (admin-boot.ts) calls mountPlatformApis with real services and
 * buildPlatformAdminSpec (admin-spec.ts) calls it with stub deps, deriving the
 * OpenAPI document from the returned `mounted` list. Adding a platform sub-app
 * therefore means touching this file only.
 *
 * Mount order is part of the contract: every platform API is mounted here,
 * before extension routes and the admin UI (/admin/*), which startAdmin mounts
 * after this call so nothing shadows them.
 */

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Hono, MiddlewareHandler } from "hono";
import { createAccountAllowedServicesApp } from "./account-allowed-services-api.ts";
import { createAccountImagesApp } from "./account-images-api.ts";
import { createAccountRepoLookupApp } from "./account-repo-lookup-api.ts";
import { createAccountsApp } from "./accounts-api.ts";
import { createAgentTemplatesApp } from "./agent-templates-api.ts";
import { type AdminDeps, createAdminApp } from "./agents-api.ts";
import { createAgentRuntimeApp } from "./api.ts";
import { createAuditEventsApp } from "./audit-events-api.ts";
import { type ChatApiDeps, createChatApiApp } from "./chat-api.ts";
import { createGithubEnterpriseApp } from "./github-enterprise-api.ts";
import { mountPlatformDoc } from "./platform-doc-route.ts";
import { createPrincipalsApp } from "./principals-api.ts";
import { createSecretsApp } from "./secrets-api.ts";

type AgentRuntimeDeps = Parameters<typeof createAgentRuntimeApp>[0];
type AccountsDeps = Parameters<typeof createAccountsApp>[0];
type AccountAllowedServicesDeps = Parameters<
  typeof createAccountAllowedServicesApp
>[0];
type AccountRepoLookupDeps = Parameters<typeof createAccountRepoLookupApp>[0];
type AccountImagesDeps = Parameters<typeof createAccountImagesApp>[0];
type PrincipalsDeps = Parameters<typeof createPrincipalsApp>[0];
type AuditEventsDeps = Parameters<typeof createAuditEventsApp>[0];
type TemplatesDeps = Parameters<typeof createAgentTemplatesApp>[0];
type GithubEnterpriseDeps = Parameters<typeof createGithubEnterpriseApp>[0];
type SecretsDeps = Parameters<typeof createSecretsApp>[0];

export interface PlatformApiDepsDoc {
  env: Record<string, string | undefined>;
  auth: MiddlewareHandler;
}

export interface PlatformApiDeps {
  runtime: AgentRuntimeDeps;
  adminApi: AdminDeps;
  /** Flag-gated GET /doc; omitted when no doc route should be mounted. */
  doc?: PlatformApiDepsDoc;
  accounts: AccountsDeps;
  principals: PrincipalsDeps;
  /** Optional so existing callers need not change (additive). */
  accountRepoLookup?: AccountRepoLookupDeps;
  /** Optional so existing callers need not change (additive). */
  accountImages?: AccountImagesDeps;
  /** Optional so existing callers need not change (additive). */
  accountAllowedServices?: AccountAllowedServicesDeps;
  /** Optional so existing callers need not change (additive). */
  auditEvents?: AuditEventsDeps;
  templates: TemplatesDeps;
  githubEnterprise: GithubEnterpriseDeps;
  /**
   * Admin chat API under /chat-api (chat-scoped key only). Optional so
   * existing callers need not change (additive); unmounted when absent.
   */
  chatApi?: ChatApiDeps;
  /**
   * Secret store API (account and agent secrets). Optional so existing
   * callers need not change (additive); unmounted when absent.
   */
  secrets?: SecretsDeps;
}

export interface MountedPlatformApp {
  name: string;
  /** Path prefix the app is mounted under on the root. */
  prefix: string;
  // biome-ignore lint/suspicious/noExplicitAny: apps carry differing Env generics
  app: OpenAPIHono<any>;
  /**
   * Whether the app's routes belong in the committed platform spec
   * (admin/openapi.platform.json). `false` only for apps deliberately kept out
   * of it; each such app must say why in `specExclusion`.
   */
  inSpec: boolean;
  specExclusion?: string;
}

export interface MountedPlatformApis {
  /** Every mounted platform app, in mount order. */
  mounted: MountedPlatformApp[];
  // biome-ignore lint/suspicious/noExplicitAny: see MountedPlatformApp.app
  adminApiApp: OpenAPIHono<any>;
  // biome-ignore lint/suspicious/noExplicitAny: see MountedPlatformApp.app
  githubEnterpriseApp: OpenAPIHono<any>;
  /** The account registries/images app, when mounted. */
  // biome-ignore lint/suspicious/noExplicitAny: see MountedPlatformApp.app
  accountImagesApp?: OpenAPIHono<any>;
  templateService: TemplatesDeps["templateService"];
}

/** Mounts every platform admin API on `root`, in the order the boot relies on. */
export function mountPlatformApis(
  // biome-ignore lint/suspicious/noExplicitAny: the root app carries arbitrary Env generics
  root: Hono<any>,
  deps: PlatformApiDeps,
): MountedPlatformApis {
  const mounted: MountedPlatformApp[] = [];
  const mount = (entry: MountedPlatformApp) => {
    root.route(entry.prefix, entry.app);
    mounted.push(entry);
  };

  // Runtime API — admin key | per-agent bearer | session JWT. Hono strips the
  // /agents prefix before dispatching, so its routes are /:id/config etc.
  mount({
    name: "runtime",
    prefix: "/agents",
    app: createAgentRuntimeApp(deps.runtime),
    inSpec: true,
  });

  // Admin CRUD API — /agents/:id/* (same prefix as runtime, different sub-paths).
  const adminApiApp = createAdminApp(deps.adminApi);
  mount({ name: "admin", prefix: "/", app: adminApiApp, inSpec: true });

  // Platform OpenAPI document — GET /doc (mounted when the host supplies doc deps).
  if (deps.doc) mountPlatformDoc(root, deps.doc);

  // Secret store API — before the accounts app: that app's admin-only
  // "/accounts/*" middleware would otherwise answer 403 to an account owner's
  // session before the secrets middleware (owner-aware) runs. Its routes are
  // disjoint from every other app's, so only the middleware order changes.
  if (deps.secrets) {
    mount({
      name: "secrets",
      prefix: "/",
      app: createSecretsApp(deps.secrets),
      inSpec: true,
    });
  }
  mount({
    name: "accounts",
    prefix: "/",
    app: createAccountsApp(deps.accounts),
    inSpec: false,
    specExclusion:
      "account administration (admin-only); never part of the committed platform spec",
  });
  // The three apps below own disjoint prefixes, so their relative order does
  // not affect routing; it is fixed to keep the committed spec's key order.
  const githubEnterpriseApp = createGithubEnterpriseApp(deps.githubEnterprise);
  mount({
    name: "github-enterprise",
    prefix: "/",
    app: githubEnterpriseApp,
    inSpec: true,
  });
  mount({
    name: "templates",
    prefix: "/",
    app: createAgentTemplatesApp(deps.templates),
    inSpec: true,
  });
  mount({
    name: "principals",
    prefix: "/",
    app: createPrincipalsApp(deps.principals),
    inSpec: true,
  });
  if (deps.auditEvents) {
    mount({
      name: "audit-events",
      prefix: "/",
      app: createAuditEventsApp(deps.auditEvents),
      inSpec: true,
    });
  }
  const accountImagesApp = deps.accountImages
    ? createAccountImagesApp(deps.accountImages)
    : undefined;
  if (accountImagesApp) {
    mount({
      name: "account-images",
      prefix: "/",
      app: accountImagesApp,
      inSpec: true,
    });
  }
  if (deps.accountAllowedServices) {
    mount({
      name: "account-allowed-services",
      prefix: "/",
      app: createAccountAllowedServicesApp(deps.accountAllowedServices),
      inSpec: true,
    });
  }
  if (deps.accountRepoLookup) {
    mount({
      name: "account-repo-lookup",
      prefix: "/",
      app: createAccountRepoLookupApp(deps.accountRepoLookup),
      inSpec: true,
    });
  }
  // Admin chat API — /chat-api/* (outside /agents/**), chat-scoped key only.
  if (deps.chatApi) {
    mount({
      name: "chat-api",
      prefix: "/",
      app: createChatApiApp(deps.chatApi),
      inSpec: true,
    });
  }

  return {
    mounted,
    adminApiApp,
    githubEnterpriseApp,
    ...(accountImagesApp ? { accountImagesApp } : {}),
    templateService: deps.templates.templateService,
  };
}
