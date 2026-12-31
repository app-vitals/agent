/**
 * runtime/route-env-vars.integration.test.ts
 * A credential route's URL and token variables, end to end: set through the
 * real admin API, turned into child-env routing by the runtime, and used by a
 * spawned process that calls the broker with only those two variables. Also:
 * disable, rename, delete, a stopped broker and clashing names.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  buildChildEnv,
  setChildEnvBrokerRouting,
} from "@app-vitals/agent-lib/child-env";
import { createAdminPrismaClient } from "../admin/src/prisma-client.ts";
import {
  createSecretDeliveryHarness,
  type SecretDeliveryHarness,
} from "../admin/src/test-support/secret-delivery-harness.ts";
import { serveCredentialBroker } from "./credential-broker.ts";
import {
  AdminCredentialRouteRegistry,
  refreshChildEnvRouting,
} from "./credential-broker-routes.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const LITERAL = "made-up-sprocket-literal-1";
const API_URL = "http://admin.sprocket.test";

describeOrSkip("credential route env variables", () => {
  let prisma: ReturnType<typeof createAdminPrismaClient>;
  let h: SecretDeliveryHarness;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    h = await createSecretDeliveryHarness(prisma);
    await h.store.setAgentSecret(h.agentId, "SPROCKET_KEY", {
      value: LITERAL,
      delivery: "broker",
    });
  });

  afterEach(async () => {
    setChildEnvBrokerRouting(null);
    await h.cleanup();
    await prisma.$disconnect();
  });

  const adminFetch = (async (input: string | URL | Request, init?: unknown) =>
    h.app.request(
      new URL(String(input)).pathname,
      init as RequestInit,
    )) as typeof fetch;

  const base = () => `/agents/${h.agentId}/credential-routes`;

  const create = (name: string, fields: Record<string, unknown>) =>
    h.request("admin", "POST", base(), {
      name,
      kind: "http",
      upstream: "https://api.sprocket.test",
      credentialSource: "secret:SPROCKET_KEY",
      policy: { methods: ["GET"], paths: ["/**"] },
      ...fields,
    });

  const patch = (id: string, body: unknown) =>
    h.request("admin", "PATCH", `${base()}/${id}`, body);

  const idOf = async (res: Response) =>
    ((await res.json()) as { route: { id: string } }).route.id;

  /** One runtime config tick, then the env a spawned process would get. */
  async function childEnv(port: number | null, env = {}) {
    await refreshChildEnvRouting({
      apiUrl: API_URL,
      agentId: h.agentId,
      apiKey: h.runtimeToken,
      fetch: adminFetch,
      port,
      apply: setChildEnvBrokerRouting,
    });
    return buildChildEnv({ SHIPWRIGHT_AGENT_TOOLS_API_KEY: "t", ...env });
  }

  it("lets a spawned process reach the upstream through the broker", async () => {
    const created = await create("sprockets", {
      urlEnvVar: "SPROCKET_URL",
      tokenEnvVar: "SPROCKET_TOKEN",
    });
    expect(created.status).toBe(201);
    const id = await idOf(created);

    const routes = new AdminCredentialRouteRegistry({
      apiUrl: API_URL,
      agentId: h.agentId,
      apiKey: h.runtimeToken,
      fetch: adminFetch,
      log: () => {},
    });
    await routes.refresh();
    const sent: Array<{ url: string; authorization: string | null }> = [];
    const broker = serveCredentialBroker({
      routes: () => routes.routes(),
      port: 0,
      write: () => {},
      fetch: (async (url: unknown, init?: RequestInit) => {
        sent.push({
          url: String(url),
          authorization: new Headers(init?.headers).get("authorization"),
        });
        return new Response("sprocket ok");
      }) as unknown as typeof fetch,
    });
    try {
      const env = await childEnv(broker.port);
      expect(env.SPROCKET_URL).toBe(
        `http://127.0.0.1:${broker.port}/sprockets`,
      );
      expect(env.SPROCKET_TOKEN).toBe("broker-managed");
      expect(JSON.stringify(env)).not.toContain(LITERAL);

      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          "const r = await fetch(process.env.SPROCKET_URL + '/v1/items', { headers: { Authorization: 'Bearer ' + process.env.SPROCKET_TOKEN } }); process.stdout.write(await r.text())",
        ],
        { env, stdout: "pipe" },
      );
      expect(await new Response(child.stdout).text()).toBe("sprocket ok");
      expect(sent).toEqual([
        {
          url: "https://api.sprocket.test/v1/items",
          authorization: `Bearer ${LITERAL}`,
        },
      ]);

      // A hand-set value wins until it is removed.
      const handSet = await childEnv(broker.port, {
        SPROCKET_TOKEN: "made-up-hand-set",
      });
      expect(handSet.SPROCKET_TOKEN).toBe("made-up-hand-set");
      expect((await childEnv(broker.port)).SPROCKET_TOKEN).toBe(
        "broker-managed",
      );

      // Broker not running: no variables.
      expect((await childEnv(null)).SPROCKET_URL).toBeUndefined();

      expect((await patch(id, { urlEnvVar: "GADGET_URL" })).status).toBe(200);
      const renamed = await childEnv(broker.port);
      expect(renamed.GADGET_URL).toContain("/sprockets");
      expect(renamed.SPROCKET_URL).toBeUndefined();
      expect(renamed.SPROCKET_TOKEN).toBe("broker-managed");

      expect((await patch(id, { enabled: false })).status).toBe(200);
      const disabled = await childEnv(broker.port);
      expect(disabled.GADGET_URL).toBeUndefined();
      expect(disabled.SPROCKET_TOKEN).toBeUndefined();

      expect((await patch(id, { enabled: true })).status).toBe(200);
      expect((await childEnv(broker.port)).GADGET_URL).toBeDefined();
      expect(
        (await h.request("admin", "DELETE", `${base()}/${id}`)).status,
      ).toBe(204);
      expect((await childEnv(broker.port)).GADGET_URL).toBeUndefined();
    } finally {
      await broker.stop();
    }
  });

  it("keeps the names on an unrelated update, clears them on null and rejects bad ones", async () => {
    const names = { urlEnvVar: "SPROCKET_URL", tokenEnvVar: "SPROCKET_TOKEN" };
    const id = await idOf(await create("sprockets", names));
    const read = async (res: Response) =>
      ((await res.json()) as { route: Record<string, unknown> }).route;

    expect(await read(await patch(id, { enabled: true }))).toMatchObject(names);
    for (const bad of [
      { urlEnvVar: "NODE_OPTIONS" },
      { tokenEnvVar: "GH_TOKEN" },
      { urlEnvVar: null },
      { kind: "git", upstream: "https://git.sprocket.test" },
    ]) {
      expect((await patch(id, bad)).status).toBe(422);
    }
    const cleared = await read(
      await patch(id, { urlEnvVar: null, tokenEnvVar: null }),
    );
    expect("urlEnvVar" in cleared).toBe(false);
    expect("tokenEnvVar" in cleared).toBe(false);
  });

  it("refuses a name another enabled route of the agent holds", async () => {
    const first = await idOf(
      await create("alpha", {
        urlEnvVar: "SPROCKET_URL",
        tokenEnvVar: "SPROCKET_TOKEN",
      }),
    );
    for (const fields of [
      { urlEnvVar: "SPROCKET_URL" },
      { urlEnvVar: "OTHER_URL", tokenEnvVar: "SPROCKET_URL" },
      { urlEnvVar: "SPROCKET_TOKEN" },
    ]) {
      expect((await create("beta", fields)).status).toBe(409);
    }
    // A disabled route may hold the name, but cannot be enabled over it.
    const spare = await create("beta", {
      urlEnvVar: "SPROCKET_URL",
      enabled: false,
    });
    expect(spare.status).toBe(201);
    const spareId = await idOf(spare);
    expect((await patch(spareId, { enabled: true })).status).toBe(409);
    expect((await patch(first, { enabled: false })).status).toBe(200);
    expect((await patch(spareId, { enabled: true })).status).toBe(200);
  });

  it("refuses renaming onto a held name but lets unrelated edits through a template-written clash", async () => {
    const alpha = await idOf(
      await create("alpha", { urlEnvVar: "SPROCKET_URL" }),
    );
    const beta = await idOf(await create("beta", { urlEnvVar: "OTHER_URL" }));

    // Each name can be renamed onto a held one; both must be refused.
    expect((await patch(beta, { urlEnvVar: "SPROCKET_URL" })).status).toBe(409);
    expect((await patch(beta, { tokenEnvVar: "SPROCKET_URL" })).status).toBe(
      409,
    );

    // A clash written past the API (as a template does) does not block an
    // edit that claims no new name.
    await prisma.agentCredentialRoute.update({
      where: { id: beta },
      data: { urlEnvVar: "SPROCKET_URL" },
    });
    expect((await patch(alpha, { enabled: true })).status).toBe(200);
    expect((await patch(beta, { enabled: true })).status).toBe(200);
  });
});
