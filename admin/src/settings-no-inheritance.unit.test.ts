/**
 * admin/src/settings-no-inheritance.unit.test.ts
 * account-consistency-6.3: the Slack config token, the enterprise GitHub Apps
 * and agent templates are per account with no deployment-wide fallback. An
 * account with no row of its own has none (it never inherits another scope's
 * row), a missing account reads as nothing, and a write without an account is
 * a 422. Pure: the services run over in-memory Prisma fakes.
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { GitHubEnterpriseAppService } from "./github-enterprise-apps.ts";
import {
  hasStoredSlackConfigToken,
  resolveSlackConfigTokenRequirement,
  SlackConfigTokenNotConfiguredError,
  SlackConfigTokenService,
  withSlackConfigToken,
} from "./slack-config-token.ts";
import type { TokenCrypto } from "./token-crypto.ts";

const crypto: TokenCrypto = {
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => v.replace(/^enc:/, ""),
} as TokenCrypto;

type Where = Record<string, unknown>;

/** Rows matched by plain-equality `where` clauses; records every query. */
function table<R extends Record<string, unknown>>(rows: R[]) {
  const queries: Where[] = [];
  const match = (where: Where = {}) =>
    rows.filter((r) =>
      Object.entries(where).every(([k, v]) => v === undefined || r[k] === v),
    );
  return {
    queries,
    findFirst: async ({ where }: { where?: Where }) => {
      queries.push(where ?? {});
      return match(where)[0] ?? null;
    },
    findUnique: async ({ where }: { where?: Where }) => {
      queries.push(where ?? {});
      return match(where)[0] ?? null;
    },
    findMany: async ({ where }: { where?: Where } = {}) => {
      queries.push(where ?? {});
      return match(where);
    },
  };
}

const ts = new Date("2026-12-01T00:00:00Z");

function slackRow(accountId: string, slackTeamId: string | null = null) {
  return {
    id: `s-${accountId}`,
    accountId,
    refreshTokenEncrypted: "enc:r",
    accessTokenEncrypted: null,
    accessTokenExpiresAt: null,
    slackTeamId,
    slackUserId: null,
    lastRotatedAt: null,
    lastError: null,
    createdAt: ts,
    updatedAt: ts,
  };
}

function appRow(accountId: string, role: string) {
  return {
    id: `g-${accountId}-${role}`,
    accountId,
    role,
    appId: "1",
    slug: "app",
    enterpriseSlug: null,
    privateKeyEncrypted: "enc:PEM",
    lastValidationStatus: null,
    lastValidatedAt: null,
    lastValidationError: null,
    createdAt: ts,
    updatedAt: ts,
  };
}

describe("SlackConfigTokenService: no deployment-wide fallback", () => {
  const slackConfigToken = table([slackRow("acct-a")]);
  const service = new SlackConfigTokenService(
    { slackConfigToken } as unknown as PrismaClient,
    crypto,
  );

  it("an account with no row of its own has none", async () => {
    expect(await service.get("acct-b")).toBeNull();
    expect(await service.resolveForAccount("acct-b")).toBeNull();
    expect((await service.resolveForAccount("acct-a"))?.accountId).toBe(
      "acct-a",
    );
  });

  it("no account reads as nothing and never queries a NULL scope", async () => {
    expect(await service.get(null)).toBeNull();
    expect(slackConfigToken.queries.some((w) => w.accountId === null)).toBe(
      false,
    );
  });

  it("refuses to save without an account (422)", async () => {
    await expect(service.save(null, { refreshToken: "r" })).rejects.toThrow(
      UnprocessableEntityError,
    );
    await expect(service.save(null, { refreshToken: "r" })).rejects.toThrow(
      /per account/,
    );
  });

  it("has no access token to mint without an account", async () => {
    const withClient = new SlackConfigTokenService(
      { slackConfigToken } as unknown as PrismaClient,
      crypto,
      undefined,
      { rotateConfigToken: async () => ({}) as never },
    );
    await expect(withClient.getAccessToken(null)).rejects.toThrow(
      SlackConfigTokenNotConfiguredError,
    );
  });
});

describe("Slack config token helpers: no inheritance", () => {
  const service = new SlackConfigTokenService(
    {
      slackConfigToken: table([slackRow("acct-a", "T1")]),
    } as unknown as PrismaClient,
    crypto,
  );

  it("hasStoredSlackConfigToken is true only for the account's own row", async () => {
    expect(await hasStoredSlackConfigToken(service, "acct-a")).toBe(true);
    expect(await hasStoredSlackConfigToken(service, "acct-b")).toBe(false);
    expect(await hasStoredSlackConfigToken(service, null)).toBe(false);
    expect(await hasStoredSlackConfigToken(service, undefined)).toBe(false);
  });

  it("another account's stored workspace never makes a paste required", async () => {
    expect(
      await resolveSlackConfigTokenRequirement(service, "acct-b", "T2"),
    ).toBe("optional");
    expect(
      await resolveSlackConfigTokenRequirement(service, "acct-a", "T2"),
    ).toBe("required");
  });

  it("withSlackConfigToken without a paste needs the account's own row", async () => {
    await expect(
      withSlackConfigToken(service, { accountId: "acct-b" }, async (t) => t),
    ).rejects.toThrow(SlackConfigTokenNotConfiguredError);
    await expect(
      withSlackConfigToken(service, { accountId: null }, async (t) => t),
    ).rejects.toThrow(SlackConfigTokenNotConfiguredError);
  });
});

describe("GitHubEnterpriseAppService: no deployment-wide fallback", () => {
  const gitHubEnterpriseApp = table([appRow("acct-a", "lookup")]);
  const service = new GitHubEnterpriseAppService(
    { gitHubEnterpriseApp } as unknown as PrismaClient,
    crypto,
  );

  it("an account with no App of its own has none", async () => {
    expect(await service.get("lookup", "acct-b")).toBeNull();
    expect(await service.getPrivateKey("lookup", "acct-b")).toBeNull();
    expect(await service.list("acct-b")).toEqual([]);
    expect((await service.get("lookup", "acct-a"))?.accountId).toBe("acct-a");
    expect(await service.getPrivateKey("lookup", "acct-a")).toBe("PEM");
  });

  it("no account reads as nothing and never queries a NULL scope", async () => {
    expect(await service.get("lookup")).toBeNull();
    expect(await service.get("lookup", null)).toBeNull();
    expect(await service.getPrivateKey("lookup")).toBeNull();
    expect(await service.list()).toEqual([]);
    expect(gitHubEnterpriseApp.queries.some((w) => w.accountId === null)).toBe(
      false,
    );
  });

  it("refuses to save without an account (422)", async () => {
    await expect(
      service.save({
        role: "lookup",
        appId: "1",
        slug: "app",
        privateKey: "PEM",
      }),
    ).rejects.toThrow(/per account/);
  });
});

describe("AgentTemplateService: templates are per account", () => {
  const service = new AgentTemplateService(
    {} as unknown as PrismaClient,
    crypto,
    { tryGetType: () => ({}) as never },
  );

  it("refuses an admin write that names no account (422)", async () => {
    await expect(service.replace({ kind: "admin" }, {}, [])).rejects.toThrow(
      UnprocessableEntityError,
    );
    await expect(
      service.replace({ kind: "admin" }, { accountId: null }, []),
    ).rejects.toThrow(/per account/);
  });
});
