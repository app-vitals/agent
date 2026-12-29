/**
 * runtime/secret-refresh.integration.test.ts
 * A replaced secret reaches a running agent at its next config refresh: the
 * runtime's own consumers (bundle env sync, credential broker registry and
 * forwarder, MCP proxy registry) stay up across the replacement and read the
 * real admin API. These consumers take no secret-specific input, so this is
 * also what an older runtime does with a referenced secret.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createAdminPrismaClient } from "../admin/src/prisma-client.ts";
import {
  createSecretDeliveryHarness,
  type SecretDeliveryHarness,
} from "../admin/src/test-support/secret-delivery-harness.ts";
import { createBundleEnvSync } from "./bundle-env.ts";
import { serveCredentialBroker } from "./credential-broker.ts";
import { AdminCredentialRouteRegistry } from "./credential-broker-routes.ts";
import { AdminBackendRegistry } from "./mcp-proxy-admin-registry.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const FIRST = "made-up-sprocket-value-1";
const SECOND = "made-up-sprocket-value-2";
const API_URL = "http://admin.sprocket.test";

describeOrSkip("secret refresh in a running agent", () => {
  let prisma: ReturnType<typeof createAdminPrismaClient>;
  let h: SecretDeliveryHarness;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    h = await createSecretDeliveryHarness(prisma);
  });

  afterEach(async () => {
    await h.cleanup();
    await prisma.$disconnect();
  });

  const adminFetch = (async (input: string | URL | Request, init?: unknown) =>
    h.app.request(
      new URL(String(input)).pathname,
      init as RequestInit,
    )) as typeof fetch;

  it("applies a replaced secret to env, broker routes and MCP headers", async () => {
    const make = async (name: string, delivery: "broker" | "exposed") => {
      const secret = await h.store.createAccountSecret(h.accountId, {
        name,
        value: FIRST,
      });
      await h.store.attachAccountSecret(h.accountId, secret.id, {
        agentId: h.agentId,
        delivery,
      });
      return secret.id;
    };
    const brokered = await make("SPROCKET_TOKEN", "broker");
    const exposed = await make("SPROCKET_ENV", "exposed");
    const base = `/agents/${h.agentId}`;
    expect(
      (
        await h.request("admin", "POST", `${base}/credential-routes`, {
          name: "sprockets",
          kind: "http",
          upstream: "https://api.sprocket.test",
          credentialSource: "secret:SPROCKET_TOKEN",
          policy: { methods: ["GET"], paths: ["/**"] },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await h.request("admin", "POST", `${base}/mcp-servers`, {
          name: "sprocket-mcp",
          transport: "http",
          url: "https://mcp.sprocket.test/mcp",
          toolAllowlist: ["search"],
          secretHeaders: {
            Authorization: { secret: "SPROCKET_TOKEN", scheme: "Bearer" },
          },
        })
      ).status,
    ).toBe(201);

    const options = {
      apiUrl: API_URL,
      agentId: h.agentId,
      apiKey: h.runtimeToken,
      fetch: adminFetch,
      log: () => {},
    };
    const routes = new AdminCredentialRouteRegistry(options);
    const backends = new AdminBackendRegistry(options);
    let mcpChanges = 0;
    backends.onChange(() => {
      mcpChanges++;
    });
    const processEnv: Record<string, string | undefined> = {};
    const applyBundleEnv = createBundleEnvSync({ processEnv });
    const refresh = async () => {
      const res = await h.request("runtime", "GET", `${base}/config`);
      const bundle = (await res.json()) as { env: Record<string, string> };
      applyBundleEnv(bundle.env);
      await routes.refresh();
      await backends.refresh();
    };

    const sent: string[] = [];
    const broker = serveCredentialBroker({
      routes: () => routes.routes(),
      port: 0,
      write: () => {},
      fetch: (async (_url: unknown, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get("authorization") ?? "");
        return new Response("ok");
      }) as unknown as typeof fetch,
    });
    const call = async () =>
      (await fetch(`http://127.0.0.1:${broker.port}/sprockets/x`)).status;
    const mcpHeader = async () =>
      (await backends.list())[0]?.settings?.transport === "http"
        ? (
            (await backends.list())[0].settings as {
              headers: Record<string, string>;
            }
          ).headers.Authorization
        : undefined;

    try {
      await refresh();
      expect(await call()).toBe(200);
      expect(sent.at(-1)).toBe(`Bearer ${FIRST}`);
      expect(await mcpHeader()).toBe(`Bearer ${FIRST}`);
      expect(processEnv.SPROCKET_ENV).toBe(FIRST);
      // The brokered value never reaches the agent env.
      expect(processEnv.SPROCKET_TOKEN).toBeUndefined();

      await h.store.replaceAccountSecretValue(h.accountId, brokered, SECOND);
      await h.store.replaceAccountSecretValue(h.accountId, exposed, SECOND);
      await refresh();
      expect(await call()).toBe(200);
      expect(sent.at(-1)).toBe(`Bearer ${SECOND}`);
      expect(await mcpHeader()).toBe(`Bearer ${SECOND}`);
      expect(mcpChanges).toBe(2);
      expect(processEnv.SPROCKET_ENV).toBe(SECOND);

      // A removed secret: the route answers 503 and sends nothing upstream.
      await h.store.deleteAccountSecret(h.accountId, brokered, {
        confirm: true,
      });
      await refresh();
      const before = sent.length;
      expect(await call()).toBe(503);
      expect(sent.length).toBe(before);
      expect(await mcpHeader()).toBeUndefined();
    } finally {
      await broker.stop();
    }
  });
});
