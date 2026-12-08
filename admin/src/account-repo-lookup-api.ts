/**
 * admin/src/account-repo-lookup-api.ts
 * Admin and platform-reader account lookup by repo (MA-2.5):
 *   POST /account-lookup/by-repos  {repos} ->
 *     {repos:[{repo,accountIds}], singleAccount, singleAccountId}
 * Auth: admin cookie, scope "*" key or a platform.read/platform.ops key
 * (service credential); every other caller class gets 403, unauthenticated callers 401.
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import type { AccountRepoLookupService } from "./account-repo-lookup.ts";
import type { IsAdminSession } from "./admin-session.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import {
  type AdminApiKey,
  type AdminAuthEnv,
  createAdminAuthFactory,
  requireAdminOrPlatformReader,
} from "./api-auth.ts";
import { ApiError } from "./errors.ts";
import {
  AccountRepoLookupBodySchema,
  AccountRepoLookupResponseSchema,
  ErrorSchema,
} from "./openapi-schemas.ts";

interface AccountRepoLookupApiDeps {
  lookup: Pick<AccountRepoLookupService, "lookupByRepos">;
  sessionSecret: string;
  adminApiKeys?: Map<string, AdminApiKey>;
  /** Re-derives the session admin flag from the allow-list per request. */
  isAdminSession?: IsAdminSession;
  agentTokenService: Pick<AgentTokenService, "validate">;
}

const jsonError = { content: { "application/json": { schema: ErrorSchema } } };

const lookupRoute = createRoute({
  method: "post",
  path: "/account-lookup/by-repos",
  tags: ["accounts"],
  summary: "Resolve repos to the accounts of the agents that list them",
  description:
    "Admin or platform.read/platform.ops. For each repo, the distinct accounts of the agents that list it, matched case-insensitively. An agent with no account counts as the default account. Also reports whether the deployment has exactly one account and its id.",
  request: {
    body: {
      content: { "application/json": { schema: AccountRepoLookupBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Accounts per repo and the single-account report",
      content: {
        "application/json": { schema: AccountRepoLookupResponseSchema },
      },
    },
    400: { description: "Bad request", ...jsonError },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden (not an admin or platform reader)",
      ...jsonError,
    },
  },
});

export function createAccountRepoLookupApp(
  deps: AccountRepoLookupApiDeps,
): OpenAPIHono<AdminAuthEnv> {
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
    if (err instanceof ApiError && err.statusCode < 500) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 409 | 422,
      );
    }
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message }, err.status as 400 | 415);
    }
    console.error("[account-repo-lookup-api] unhandled error:", err);
    return c.json({ error: "Internal server error" }, 500);
  });

  app.use(
    "/account-lookup/*",
    createAdminAuthFactory({
      sessionSecret: deps.sessionSecret,
      agentTokenService: deps.agentTokenService,
      adminApiKeys: deps.adminApiKeys,
      isAdminSession: deps.isAdminSession,
    })(),
  );

  app.openapi(lookupRoute, async (c) => {
    requireAdminOrPlatformReader(c);
    const { repos } = c.req.valid("json");
    return c.json(await deps.lookup.lookupByRepos(repos), 200);
  });

  return app;
}
