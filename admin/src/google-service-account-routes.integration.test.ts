/**
 * Google service account credential routes against a real PostgreSQL DB, over
 * the real admin API and the template service, with the metadata server and
 * the token endpoint injected: the allowlist on every save and every resolve,
 * token refresh, and how a template item reaches the agent's row.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import {
  type FakeGoogleTokenEndpoints,
  fakeGoogleTokenEndpoints,
  fakeGoogleTokenService,
  GOOGLE_READER,
  GOOGLE_UNLISTED,
  type MovableClock,
  movableClock,
} from "./google-service-account.fixtures.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type { SpecialtyType } from "./specialty-types.ts";
import {
  createSecretDeliveryHarness,
  HARNESS_KEY,
  type SecretDeliveryHarness,
} from "./test-support/secret-delivery-harness.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const MINUTE = 60_000;
const TYPE: SpecialtyType = {
  name: "specialist",
  displayName: "Specialist",
  templatesDir: "workspace/",
  tools: ["Read"],
  requiredEnv: [],
};
const registry = {
  tryGetType: (s: string) => (s === TYPE.name ? TYPE : undefined),
};

const source = (email: string) => `google-service-account:${email}`;
const definition = {
  kind: "http",
  upstream: "https://logging.googleapis.com/",
  credentialSource: source(GOOGLE_READER),
  policy: {
    methods: ["GET"],
    paths: ["/v2/projects/**"],
    rules: [{ method: "POST", path: "/v2/entries:list" }],
  },
};

interface ResolvedRoute {
  name: string;
  policy: unknown;
  credential: { source: string; value: string | null };
}

describeOrSkip("Google service account credential routes", () => {
  let prisma: PrismaClient;
  let h: SecretDeliveryHarness;
  let clock: MovableClock;
  let google: FakeGoogleTokenEndpoints;
  let app: Hono;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    h = await createSecretDeliveryHarness(prisma);
    clock = movableClock("2026-01-01T00:00:00Z");
    google = fakeGoogleTokenEndpoints(clock);
    app = appAllowing([GOOGLE_READER]);
  });

  afterEach(async () => {
    await prisma.agentTemplate.deleteMany({
      where: { accountId: h.accountId },
    });
    await h.cleanup();
    await prisma.$disconnect();
  });

  /** An admin with this allowlist, over the same rows. */
  const appAllowing = (allowlist: readonly string[]) =>
    h.appWith({
      googleTokens: fakeGoogleTokenService(clock, google, allowlist),
    });

  const base = () => `/agents/${h.agentId}/credential-routes`;

  const create = (over: Record<string, unknown> = {}, target: Hono = app) =>
    h.request(
      "admin",
      "POST",
      base(),
      { name: "logs", ...definition, ...over },
      target,
    );

  const rows = () =>
    prisma.agentCredentialRoute.findMany({ where: { agentId: h.agentId } });

  async function resolvedLogs(target: Hono = app): Promise<ResolvedRoute> {
    const res = await h.request(
      "runtime",
      "GET",
      `${base()}/resolved`,
      undefined,
      target,
    );
    expect(res.status).toBe(200);
    const { routes } = (await res.json()) as { routes: ResolvedRoute[] };
    const found = routes.find((r) => r.name === "logs");
    if (!found) throw new Error("no logs route");
    return found;
  }

  it("stores the account name only and serves a token that is replaced before it expires", async () => {
    const res = await create();
    expect(res.status).toBe(201);
    expect((await rows())[0]).toMatchObject({
      sourceKind: "google-service-account",
      sourceRef: GOOGLE_READER,
      literalEncrypted: null,
      secretApproval: null,
    });
    // Saving never mints.
    expect(google.calls).toEqual([]);

    expect(await resolvedLogs()).toMatchObject({
      policy: definition.policy,
      // Served as a literal, so a runtime older than this source works too.
      credential: { source: "literal", value: "made-up-google-token-1" },
    });
    clock.advance(45 * MINUTE);
    expect((await resolvedLogs()).credential.value).toBe(
      "made-up-google-token-1",
    );
    clock.advance(6 * MINUTE);
    expect((await resolvedLogs()).credential.value).toBe(
      "made-up-google-token-2",
    );
  });

  it("refuses an account outside the allowlist on create and update", async () => {
    const refused = await create({ credentialSource: source(GOOGLE_UNLISTED) });
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("allowlist");
    // An empty allowlist, and an admin with no source at all, refuse all.
    expect((await create({}, appAllowing([]))).status).toBe(422);
    expect((await create({}, h.app)).status).toBe(422);
    expect(await rows()).toEqual([]);

    const { route } = (await (await create()).json()) as {
      route: { id: string };
    };
    const patch = (body: unknown, target: Hono = app) =>
      h.request("admin", "PATCH", `${base()}/${route.id}`, body, target);
    expect(
      (await patch({ credentialSource: source(GOOGLE_UNLISTED) })).status,
    ).toBe(422);
    expect((await patch({ upstream: "https://example.com" })).status).toBe(422);
    // Any save counts, also one that leaves the source alone.
    expect((await patch({ name: "logs-2" }, appAllowing([]))).status).toBe(422);
    expect((await patch({ enabled: true })).status).toBe(200);
    expect((await rows())[0]).toMatchObject({
      name: "logs",
      sourceRef: GOOGLE_READER,
      upstream: definition.upstream,
    });
  });

  it("refuses an account outside the allowlist when resolving, even with a stored row", async () => {
    await create();
    expect((await resolvedLogs()).credential.value).not.toBeNull();
    const calls = google.calls.length;
    for (const target of [appAllowing([]), appAllowing([GOOGLE_UNLISTED])]) {
      expect((await resolvedLogs(target)).credential).toEqual({
        source: "literal",
        value: null,
      });
    }
    // A row changed behind the API: another account, or another host.
    await prisma.agentCredentialRoute.updateMany({
      where: { agentId: h.agentId },
      data: { sourceRef: GOOGLE_UNLISTED },
    });
    expect((await resolvedLogs()).credential.value).toBeNull();
    await prisma.agentCredentialRoute.updateMany({
      where: { agentId: h.agentId },
      data: { sourceRef: GOOGLE_READER, upstream: "https://example.com/" },
    });
    expect((await resolvedLogs()).credential.value).toBeNull();
    expect(google.calls).toHaveLength(calls);
  });

  it("keeps serving the other routes when Google refuses a token", async () => {
    await create();
    await h.store.setAgentSecret(h.agentId, "WIDGETS_KEY", {
      value: "made-up-widgets-value",
      delivery: "broker",
    });
    await create({
      name: "widgets",
      upstream: "https://api.example.com",
      credentialSource: "secret:WIDGETS_KEY",
    });
    google.respondWith(() => new Response("denied", { status: 403 }));
    const res = await h.request(
      "runtime",
      "GET",
      `${base()}/resolved`,
      undefined,
      app,
    );
    const { routes } = (await res.json()) as { routes: ResolvedRoute[] };
    const values = Object.fromEntries(
      routes.map((r) => [r.name, r.credential.value]),
    );
    expect(values).toMatchObject({
      logs: null,
      widgets: "made-up-widgets-value",
    });
  });

  it("clears a stored literal when a route moves to a service account", async () => {
    const row = await prisma.agentCredentialRoute.create({
      data: {
        agentId: h.agentId,
        name: "logs",
        kind: "http",
        upstream: definition.upstream,
        sourceKind: "literal",
        literalEncrypted: "made-up-ciphertext",
        policy: definition.policy,
      },
    });
    const res = await h.request(
      "admin",
      "PATCH",
      `${base()}/${row.id}`,
      { credentialSource: source(GOOGLE_READER) },
      app,
    );
    expect(res.status).toBe(200);
    expect((await rows())[0]).toMatchObject({
      sourceKind: "google-service-account",
      literalEncrypted: null,
    });
  });

  describe("template items", () => {
    const actor = { kind: "admin" } as const;

    function templates(allowlist?: readonly string[]) {
      const crypto = makeStrictTokenCrypto(HARNESS_KEY);
      if (!crypto) throw new Error("test crypto");
      const engine = new AgentTemplateReconcileService(
        prisma,
        crypto,
        registry,
      );
      const service = new AgentTemplateService(
        prisma,
        crypto,
        registry,
        engine,
      );
      if (allowlist) {
        service.setGoogleServiceAccounts(
          fakeGoogleTokenService(clock, google, allowlist),
        );
      }
      return service;
    }

    const item = (over: Record<string, unknown> = {}) => ({
      kind: "credentialRoute" as const,
      key: "logs",
      payload: { ...definition, ...over },
    });
    const scope = () => ({
      accountId: h.accountId,
      specialty: TYPE.name,
    });

    it("gives following agents the route, which then resolves to a token", async () => {
      const service = templates([GOOGLE_READER, GOOGLE_UNLISTED]);
      const { template } = await service.replace(actor, scope(), [item()]);
      expect(template.items[0]?.payload).toMatchObject({
        credentialSource: source(GOOGLE_READER),
      });
      expect(template.items[0]?.payload).not.toHaveProperty("credentialValue");
      const [row] = await rows();
      expect(row).toMatchObject({
        source: "template",
        sourceKind: "google-service-account",
        sourceRef: GOOGLE_READER,
        literalEncrypted: null,
        policy: definition.policy,
      });
      expect((await resolvedLogs()).credential.value).toBe(
        "made-up-google-token-1",
      );

      await service.putItem(
        actor,
        template.id,
        item({ credentialSource: source(GOOGLE_UNLISTED) }),
      );
      expect((await rows())[0]).toMatchObject({
        id: row?.id,
        sourceRef: GOOGLE_UNLISTED,
      });
      // The admin that resolves still has its own say.
      expect((await resolvedLogs()).credential.value).toBeNull();

      await service.deleteItem(actor, template.id, "credentialRoute", "logs");
      expect(await rows()).toEqual([]);
    });

    it("refuses an account outside the allowlist on both writes", async () => {
      const unlisted = item({ credentialSource: source(GOOGLE_UNLISTED) });
      for (const service of [templates(), templates([])]) {
        await expect(
          service.replace(actor, scope(), [item()]),
        ).rejects.toMatchObject({ statusCode: 422 });
      }
      const service = templates([GOOGLE_READER]);
      await expect(
        service.replace(actor, scope(), [unlisted]),
      ).rejects.toMatchObject({ statusCode: 422 });
      const { template } = await service.replace(actor, scope(), []);
      await expect(
        service.putItem(actor, template.id, unlisted),
      ).rejects.toMatchObject({ statusCode: 422 });
      expect((await service.get(actor, template.id)).items).toEqual([]);
      expect(await rows()).toEqual([]);
    });
  });
});
