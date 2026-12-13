/**
 * admin/src/account-route-auth-sweep.smoke.test.ts
 *
 * Every route of the accounts, account-images, principals, audit-events, agent-templates, account-repo-lookup,
 * account-allowed-services and GitHub Enterprise API apps must reject an unauthenticated request, or be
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
import { createAccountImagesApp } from "./account-images-api.ts";
import { createAccountAllowedServicesApp } from "./account-allowed-services-api.ts";
import { createAccountRepoLookupApp } from "./account-repo-lookup-api.ts";
import { createAccountsApp } from "./accounts-api.ts";
import { createAgentTemplatesApp } from "./agent-templates-api.ts";
import { createAuditEventsApp } from "./audit-events-api.ts";
import { createGithubEnterpriseApp } from "./github-enterprise-api.ts";
import { createPrincipalsApp } from "./principals-api.ts";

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
