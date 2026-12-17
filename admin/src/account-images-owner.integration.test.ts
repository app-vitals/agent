/**
 * admin/src/account-images-owner.integration.test.ts
 * Per-account scoping of registries and images for account owners against a
 * real PostgreSQL DB (owner own account ok, other account 403, admin all) and
 * audit attribution of owner mutations (actor kind session, owner email).
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountImageRegistration } from "./account-image-registration.ts";
import {
  AccountImageService,
  AccountRegistryService,
} from "./account-images.ts";
import { createAccountImagesApp } from "./account-images-api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import type { CallerScope } from "./caller-scope.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { makeResolveDouble } from "./test-support/fake-account-images.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SECRET = "images-owner-int-secret-32-bytes!!!";
const KEY = "0000000000000000000000000000000000000000000000000000000000000004";
const PULL_SECRET = "owner-made-up-pull-secret";
const ACCT_A = "acct-owner-int-a";
const ACCT_B = "acct-owner-int-b";
const OWNER_A = "owner-a@example.test";
const MEMBER_A = "member-a@example.test";
const ADMIN = "admin@example.test";

const SCOPES: Record<string, CallerScope> = {
  [OWNER_A]: { kind: "scoped", accountId: ACCT_A, agentIds: [], role: "owner" },
  [MEMBER_A]: {
    kind: "scoped",
    accountId: ACCT_A,
    agentIds: [],
    role: "member",
  },
  [ADMIN]: { kind: "all" },
};

async function cookie(email: string): Promise<string> {
  const token = await sign(
    {
      userId: `u-${email}`,
      email,
      isAdmin: email === ADMIN,
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SECRET,
    "HS256",
  );
  return `admin_session=${token}`;
}

describeOrSkip("owner-managed registries and images (integration)", () => {
  let prisma: PrismaClient;
  let root: Hono;

  const call = async (
    email: string,
    method: string,
    path: string,
    body?: unknown,
  ) =>
    root.request(path, {
      method,
      headers: {
        cookie: await cookie(email),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    for (const id of [ACCT_A, ACCT_B]) {
      await prisma.account.upsert({
        where: { id },
        create: { id, name: `Owner Int ${id}`, maxAgents: 1 },
        update: {},
      });
    }
    await prisma.adminAuditEvent.deleteMany({
      where: { accountId: { in: [ACCT_A, ACCT_B] } },
    });
    const registries = new AccountRegistryService(prisma, makeTokenCrypto(KEY));
    const images = new AccountImageService(prisma);
    const double = makeResolveDouble({});
    const api = createAccountImagesApp({
      registries,
      images,
      registration: new AccountImageRegistration({
        registries,
        images,
        resolveDigest: double.resolveDigest,
        fetch: async () => new Response(null),
      }),
      sessionSecret: SECRET,
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
      agentTokenService: { validate: async () => null } as never,
      isAdminSession: ({ isAdmin }) => isAdmin === true,
      callerScopeResolver: async (email) =>
        SCOPES[email] ?? { kind: "scoped", accountId: null, agentIds: [] },
    });
    root = new Hono();
    root.use("*", auditContextMiddleware({ env: {} }));
    root.use(
      "*",
      auditMiddleware({
        recorder: new AuditRecorder({
          prisma,
          log: () => {},
          logError: () => {},
        }),
        actions: AUDIT_ACTIONS,
      }),
    );
    root.route("/", api);
  });

  afterEach(async () => {
    for (const accountId of [ACCT_A, ACCT_B]) {
      await prisma.accountImage.deleteMany({ where: { accountId } });
      await prisma.accountRegistry.deleteMany({ where: { accountId } });
    }
    await prisma.adminAuditEvent.deleteMany({
      where: { accountId: { in: [ACCT_A, ACCT_B] } },
    });
    await prisma.$disconnect();
  });

  it("scopes an owner to their own account, admins to all, members to none", async () => {
    const regA = await call(OWNER_A, "POST", `/accounts/${ACCT_A}/registries`, {
      name: "main",
      host: "registry.example.test",
      credential: `puller:${PULL_SECRET}`,
    });
    expect(regA.status).toBe(201);
    const regAId = ((await regA.json()) as { id: string }).id;

    const regB = await call(ADMIN, "POST", `/accounts/${ACCT_B}/registries`, {
      name: "main",
      host: "registry.example.test",
    });
    expect(regB.status).toBe(201);
    const regBId = ((await regB.json()) as { id: string }).id;

    // Owner: own account ok, other account 403.
    expect(
      (await call(OWNER_A, "GET", `/accounts/${ACCT_A}/registries`)).status,
    ).toBe(200);
    for (const [m, p, b] of [
      ["GET", `/accounts/${ACCT_B}/registries`],
      ["DELETE", `/accounts/${ACCT_B}/registries/${regBId}`],
      [
        "PUT",
        `/accounts/${ACCT_B}/registries/${regBId}/credential`,
        { credential: "x" },
      ],
      ["GET", `/accounts/${ACCT_B}/images`],
    ] as Array<[string, string, unknown?]>) {
      expect((await call(OWNER_A, m, p, b)).status).toBe(403);
    }
    expect(await prisma.accountRegistry.count({ where: { id: regBId } })).toBe(
      1,
    );

    // Owner registers, lists, reads, re-resolves and deletes an image.
    const img = await call(OWNER_A, "POST", `/accounts/${ACCT_A}/images`, {
      registryId: regAId,
      repository: "team/app",
      tag: "1.0.0",
    });
    expect(img.status).toBe(201);
    const imgId = ((await img.json()) as { id: string }).id;
    expect(
      (await call(OWNER_A, "GET", `/accounts/${ACCT_A}/images/${imgId}`))
        .status,
    ).toBe(200);
    expect(
      (
        await call(
          OWNER_A,
          "POST",
          `/accounts/${ACCT_A}/images/${imgId}/re-resolve`,
        )
      ).status,
    ).toBe(200);

    // Member: 403 on their own account; admin: every account.
    expect(
      (await call(MEMBER_A, "GET", `/accounts/${ACCT_A}/registries`)).status,
    ).toBe(403);
    expect(
      (await call(ADMIN, "GET", `/accounts/${ACCT_A}/images`)).status,
    ).toBe(200);
    expect(
      (await call(ADMIN, "GET", `/accounts/${ACCT_B}/registries`)).status,
    ).toBe(200);

    expect(
      (await call(OWNER_A, "DELETE", `/accounts/${ACCT_A}/images/${imgId}`))
        .status,
    ).toBe(204);
    expect(
      (
        await call(
          OWNER_A,
          "PUT",
          `/accounts/${ACCT_A}/registries/${regAId}/credential`,
          { credential: null },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          OWNER_A,
          "DELETE",
          `/accounts/${ACCT_A}/registries/${regAId}`,
        )
      ).status,
    ).toBe(204);
  });

  it("never returns the credential and stores it encrypted", async () => {
    const res = await call(OWNER_A, "POST", `/accounts/${ACCT_A}/registries`, {
      name: "main",
      host: "registry.example.test",
      credential: `puller:${PULL_SECRET}`,
    });
    const text = await res.text();
    expect(text).not.toContain(PULL_SECRET);
    const list = await (
      await call(OWNER_A, "GET", `/accounts/${ACCT_A}/registries`)
    ).text();
    expect(list).not.toContain(PULL_SECRET);
    const raw = await prisma.accountRegistry.findFirstOrThrow({
      where: { accountId: ACCT_A },
    });
    expect(raw.credentialEncrypted).not.toContain(PULL_SECRET);
  });

  it("attributes owner mutations to the owner's email as a session actor", async () => {
    const res = await call(OWNER_A, "POST", `/accounts/${ACCT_A}/registries`, {
      name: "main",
      host: "registry.example.test",
      credential: `puller:${PULL_SECRET}`,
    });
    const id = ((await res.json()) as { id: string }).id;
    await call(
      OWNER_A,
      "PUT",
      `/accounts/${ACCT_A}/registries/${id}/credential`,
      {
        credential: "rotated-owner-made-up-secret",
      },
    );
    await call(OWNER_A, "DELETE", `/accounts/${ACCT_A}/registries/${id}`);

    const rows = await prisma.adminAuditEvent.findMany({
      where: { accountId: ACCT_A },
      orderBy: { createdAt: "asc" },
    });
    expect(rows.map((r) => r.action)).toEqual([
      "account.registry.create",
      "account.registry.update-credential",
      "account.registry.delete",
    ]);
    for (const r of rows) {
      expect(r.actorKind).toBe("session");
      expect(r.actorEmail).toBe(OWNER_A);
      expect(r.outcome).toBe("success");
    }
    const text = JSON.stringify(rows);
    expect(text).not.toContain(PULL_SECRET);
    expect(text).not.toContain("rotated-owner-made-up-secret");
  });
});
