import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
  dropCoveredLegacyGitHubAppEnv,
  planGitHubAppBackfill,
  planLegacyGitHubAppEnvDrop,
  serializeAgentGitHubApp,
  sortAgentGitHubApps,
  toConfigBundleApps,
} from "./agent-github-apps.ts";
import type { TokenCrypto } from "./token-crypto.ts";

// Reversible fake cipher so the tests can tell ciphertext from plain text.
const fakeCrypto: TokenCrypto = {
  encrypt: (s) => `enc(${s})`,
  decrypt: (s) => {
    const m = /^enc\((.*)\)$/s.exec(s);
    if (!m) throw new Error("not ciphertext");
    return m[1] as string;
  },
};

function envRows(env: Record<string, string>) {
  return Object.entries(env).map(([key, value]) => ({
    key,
    value: fakeCrypto.encrypt(value),
  }));
}

const PEM =
  "-----BEGIN RSA PRIVATE KEY-----\nMIIfake\n-----END RSA PRIVATE KEY-----";

describe("sortAgentGitHubApps", () => {
  const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));

  it("orders by priority ascending", () => {
    const sorted = sortAgentGitHubApps([
      { id: "c", appId: "3", priority: 2, createdAt: t(0) },
      { id: "a", appId: "1", priority: 0, createdAt: t(0) },
      { id: "b", appId: "2", priority: 1, createdAt: t(0) },
    ]);
    expect(sorted.map((a) => a.id)).toEqual(["a", "b", "c"]);
  });

  it("breaks priority ties by createdAt, then numeric appId, then id", () => {
    const sorted = sortAgentGitHubApps([
      { id: "z", appId: "100", priority: 0, createdAt: t(1) },
      { id: "y", appId: "20", priority: 0, createdAt: t(1) },
      { id: "x", appId: "999", priority: 0, createdAt: t(0) },
      { id: "w", appId: "20", priority: 0, createdAt: t(1) },
    ]);
    expect(sorted.map((a) => a.id)).toEqual(["x", "w", "y", "z"]);
  });

  it("does not mutate its input", () => {
    const input = [
      { id: "b", appId: "2", priority: 1, createdAt: t(0) },
      { id: "a", appId: "1", priority: 0, createdAt: t(0) },
    ];
    sortAgentGitHubApps(input);
    expect(input.map((a) => a.id)).toEqual(["b", "a"]);
  });

  it("is deterministic regardless of input order", () => {
    const apps = [
      { id: "a", appId: "5", priority: 1, createdAt: t(2) },
      { id: "b", appId: "5", priority: 1, createdAt: t(1) },
      { id: "c", appId: "4", priority: 0, createdAt: t(3) },
    ];
    const forward = sortAgentGitHubApps(apps).map((a) => a.id);
    const reversed = sortAgentGitHubApps([...apps].reverse()).map((a) => a.id);
    expect(forward).toEqual(["c", "b", "a"]);
    expect(reversed).toEqual(forward);
  });
});

describe("planGitHubAppBackfill", () => {
  it("full set: plain columns decrypted, secrets copied as ciphertext", () => {
    const rows = envRows({
      GH_APP_ID: "1001",
      GH_APP_SLUG: "example-app",
      GH_APP_CLIENT_ID: "Iv1.abc123",
      GH_APP_CLIENT_SECRET: "client-secret-value",
      GH_APP_PRIVATE_KEY: PEM,
      GH_APP_INSTALLATION_ID: "555",
    });
    const plan = planGitHubAppBackfill(rows, fakeCrypto);
    expect(plan).toEqual({
      kind: "create",
      data: {
        appId: "1001",
        slug: "example-app",
        clientId: "Iv1.abc123",
        privateKeyEncrypted: `enc(${PEM})`,
        clientSecretEncrypted: "enc(client-secret-value)",
        installationId: "555",
        priority: 0,
      },
      warnings: [],
    });
  });

  it("set without GH_APP_INSTALLATION_ID leaves the pin null", () => {
    const plan = planGitHubAppBackfill(
      envRows({
        GH_APP_ID: "1002",
        GH_APP_SLUG: "example-app-two",
        GH_APP_CLIENT_ID: "Iv1.def456",
        GH_APP_CLIENT_SECRET: "s",
        GH_APP_PRIVATE_KEY: PEM,
      }),
      fakeCrypto,
    );
    expect(plan.kind).toBe("create");
    if (plan.kind !== "create") return;
    expect(plan.data.installationId).toBeNull();
  });

  it("manual-paste set (ID, INSTALLATION_ID, KEY only) creates with null slug/clientId/secret", () => {
    const plan = planGitHubAppBackfill(
      envRows({
        GH_APP_ID: "1003",
        GH_APP_INSTALLATION_ID: "777",
        GH_APP_PRIVATE_KEY: PEM,
      }),
      fakeCrypto,
    );
    expect(plan).toEqual({
      kind: "create",
      data: {
        appId: "1003",
        slug: null,
        clientId: null,
        privateKeyEncrypted: `enc(${PEM})`,
        clientSecretEncrypted: null,
        installationId: "777",
        priority: 0,
      },
      warnings: [],
    });
  });

  it("ID only is skipped: no private key", () => {
    const plan = planGitHubAppBackfill(
      envRows({ GH_APP_ID: "1004" }),
      fakeCrypto,
    );
    expect(plan).toEqual({
      kind: "skip",
      appId: "1004",
      reason: "GH_APP_PRIVATE_KEY missing",
    });
  });

  it("ID + SLUG without key is skipped", () => {
    const plan = planGitHubAppBackfill(
      envRows({ GH_APP_ID: "1005", GH_APP_SLUG: "example-app" }),
      fakeCrypto,
    );
    expect(plan.kind).toBe("skip");
    if (plan.kind !== "skip") return;
    expect(plan.reason).toBe("GH_APP_PRIVATE_KEY missing");
  });

  it("an empty stored private key value counts as missing", () => {
    const plan = planGitHubAppBackfill(
      [
        ...envRows({ GH_APP_ID: "1006" }),
        { key: "GH_APP_PRIVATE_KEY", value: "" },
      ],
      fakeCrypto,
    );
    expect(plan.kind).toBe("skip");
  });

  it("a non-numeric GH_APP_ID is skipped", () => {
    const plan = planGitHubAppBackfill(
      envRows({ GH_APP_ID: "not-a-number", GH_APP_PRIVATE_KEY: PEM }),
      fakeCrypto,
    );
    expect(plan).toEqual({
      kind: "skip",
      appId: null,
      reason: "GH_APP_ID is not a positive integer",
    });
  });

  it("no GH_APP_ID row means nothing to backfill", () => {
    expect(
      planGitHubAppBackfill(envRows({ GH_APP_SLUG: "x" }), fakeCrypto),
    ).toEqual({ kind: "none" });
  });

  it("drops malformed optional fields with a warning instead of skipping", () => {
    const plan = planGitHubAppBackfill(
      envRows({
        GH_APP_ID: " 1007 ",
        GH_APP_SLUG: "bad slug/with path",
        GH_APP_CLIENT_ID: "bad?id",
        GH_APP_INSTALLATION_ID: "abc",
        GH_APP_PRIVATE_KEY: PEM,
      }),
      fakeCrypto,
    );
    expect(plan.kind).toBe("create");
    if (plan.kind !== "create") return;
    expect(plan.data.appId).toBe("1007");
    expect(plan.data.slug).toBeNull();
    expect(plan.data.clientId).toBeNull();
    expect(plan.data.installationId).toBeNull();
    expect(plan.warnings).toEqual([
      "GH_APP_SLUG malformed, dropped",
      "GH_APP_CLIENT_ID malformed, dropped",
      "GH_APP_INSTALLATION_ID not a positive integer, dropped",
    ]);
  });

  it("never decrypts the private key or client secret", () => {
    let decrypted: string[] = [];
    const spy: TokenCrypto = {
      encrypt: fakeCrypto.encrypt,
      decrypt: (s) => {
        const v = fakeCrypto.decrypt(s);
        decrypted.push(v);
        return v;
      },
    };
    decrypted = [];
    planGitHubAppBackfill(
      envRows({
        GH_APP_ID: "1008",
        GH_APP_PRIVATE_KEY: PEM,
        GH_APP_CLIENT_SECRET: "top-secret",
      }),
      spy,
    );
    expect(decrypted).not.toContain(PEM);
    expect(decrypted).not.toContain("top-secret");
  });
});

describe("20261204000000_add_agent_github_app migration", () => {
  // Consumers run an additive-only migration guard: CREATE TABLE / INDEX and a
  // FK on a table created in the same migration only. The GH_APP_* backfill
  // therefore lives in backfillAgentGitHubAppsFromEnv, never in this SQL.
  it("is additive-only: no INSERT/UPDATE/DELETE/DROP, only allowed statements", async () => {
    const sql = await Bun.file(
      join(
        import.meta.dir,
        "../prisma/migrations/20261204000000_add_agent_github_app/migration.sql",
      ),
    ).text();
    const statements = sql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(statement).toMatch(
        /^(CREATE TABLE "AgentGitHubApp"|CREATE (UNIQUE )?INDEX|ALTER TABLE "AgentGitHubApp" ADD CONSTRAINT "\w+" FOREIGN KEY)/,
      );
      expect(
        statement.replace(/\bON (DELETE|UPDATE) CASCADE/g, ""),
      ).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|RENAME)\b/i);
    }
  });
});

describe("serializeAgentGitHubApp (masking)", () => {
  const view = {
    id: "row1",
    agentId: "agent1",
    appId: "12345",
    slug: "my-app",
    clientId: "Iv1.abcdef0123456789",
    installationId: null,
    priority: 0,
    hasPrivateKey: true,
    hasClientSecret: false,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
  };

  it("emits ISO dates and the key flags", () => {
    expect(serializeAgentGitHubApp(view)).toEqual({
      ...view,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
  });

  it("drops anything that is not a declared read field (no key leakage)", () => {
    const leaky = {
      ...view,
      privateKey: PEM,
      privateKeyEncrypted: "cipher",
      clientSecret: "s3cret",
      clientSecretEncrypted: "cipher2",
    };
    const json = JSON.stringify(serializeAgentGitHubApp(leaky));
    for (const needle of [PEM, "cipher", "s3cret", "privateKey"]) {
      expect(json).not.toContain(needle);
    }
  });
});

describe("toConfigBundleApps", () => {
  it("carries the decrypted keys in priority order for the runtime", () => {
    const apps = toConfigBundleApps([
      {
        id: "row1",
        appId: "12345",
        slug: "my-app",
        clientId: null,
        installationId: "99",
        priority: 0,
        privateKey: PEM,
        clientSecret: "s3cret",
      },
      {
        id: "row2",
        appId: "67890",
        slug: null,
        clientId: null,
        installationId: null,
        priority: 1,
        privateKey: PEM,
        clientSecret: null,
      },
    ]);
    expect(apps.map((a) => a.appId)).toEqual(["12345", "67890"]);
    expect(apps[0]).toEqual({
      id: "row1",
      appId: "12345",
      slug: "my-app",
      clientId: null,
      installationId: "99",
      priority: 0,
      privateKey: PEM,
      clientSecret: "s3cret",
    });
    expect(apps[1]?.clientSecret).toBeNull();
  });
});

describe("planLegacyGitHubAppEnvDrop (safe-drop guard)", () => {
  const row = (agentId: string, key: string, value: string) => ({
    agentId,
    key,
    value: fakeCrypto.encrypt(value),
  });
  const plan = (
    env: ReturnType<typeof row>[],
    apps: Array<{ agentId: string; appId: string }>,
  ) => planLegacyGitHubAppEnvDrop(env, apps, fakeCrypto);

  it("covers an agent whose GH_APP_ID matches a table row", () => {
    const r = plan(
      [row("a1", "GH_APP_ID", " 42 "), row("a1", "GH_APP_PRIVATE_KEY", PEM)],
      [{ agentId: "a1", appId: "42" }],
    );
    expect(r).toEqual({ covered: ["a1"], skipped: [] });
  });

  it("skips an agent with no table row at all", () => {
    const r = plan([row("a1", "GH_APP_ID", "42")], []);
    expect(r.covered).toEqual([]);
    expect(r.skipped[0]?.agentId).toBe("a1");
  });

  it("skips when the table row is for a different app or another agent", () => {
    const r = plan(
      [row("a1", "GH_APP_ID", "42"), row("a2", "GH_APP_ID", "43")],
      [
        { agentId: "a1", appId: "99" },
        { agentId: "a3", appId: "43" },
      ],
    );
    expect(r.covered).toEqual([]);
    expect(r.skipped.map((s) => s.agentId)).toEqual(["a1", "a2"]);
  });

  it("skips leftovers with no GH_APP_ID, a non-numeric id or an unreadable id", () => {
    const apps = [
      { agentId: "a1", appId: "42" },
      { agentId: "a2", appId: "42" },
      { agentId: "a3", appId: "42" },
    ];
    const r = plan(
      [
        row("a1", "GH_APP_SLUG", "orphan"),
        row("a2", "GH_APP_ID", "abc"),
        { agentId: "a3", key: "GH_APP_ID", value: "not-ciphertext" },
      ],
      apps,
    );
    expect(r.covered).toEqual([]);
    expect(r.skipped.map((s) => s.agentId)).toEqual(["a1", "a2", "a3"]);
  });

  it("mixes covered and uncovered agents, covering only the matching one", () => {
    const r = plan(
      [row("a1", "GH_APP_ID", "1"), row("a2", "GH_APP_ID", "2")],
      [{ agentId: "a2", appId: "2" }],
    );
    expect(r.covered).toEqual(["a2"]);
    expect(r.skipped.map((s) => s.agentId)).toEqual(["a1"]);
  });
});

describe("dropCoveredLegacyGitHubAppEnv", () => {
  function fakePrisma(
    env: Array<{ agentId: string; key: string; value: string }>,
    apps: Array<{ agentId: string; appId: string }>,
    failDeleteFor?: string,
  ) {
    const deleted: Array<{ agentId: string; keys: string[] }> = [];
    const prisma = {
      agentEnv: {
        findMany: async () => env,
        deleteMany: async (args: {
          where: { agentId: string; key: { in: string[] } };
        }) => {
          if (args.where.agentId === failDeleteFor) {
            throw Object.assign(new Error("boom"), { code: "P1001" });
          }
          deleted.push({
            agentId: args.where.agentId,
            keys: args.where.key.in,
          });
          return { count: 2 };
        },
      },
      agentGitHubApp: { findMany: async () => apps },
    };
    return { prisma: prisma as never, deleted };
  }
  const quiet = { log: () => {}, warn: () => {} };
  const enc = (agentId: string, key: string, value: string) => ({
    agentId,
    key,
    value: fakeCrypto.encrypt(value),
  });

  it("deletes only covered agents' legacy keys and reports the rest", async () => {
    const { prisma, deleted } = fakePrisma(
      [enc("a1", "GH_APP_ID", "1"), enc("a2", "GH_APP_ID", "2")],
      [{ agentId: "a1", appId: "1" }],
    );
    const r = await dropCoveredLegacyGitHubAppEnv({
      prisma,
      crypto: fakeCrypto,
      logger: quiet,
    });
    expect(r.dropped).toEqual([{ agentId: "a1", rows: 2 }]);
    expect(r.skipped.map((s) => s.agentId)).toEqual(["a2"]);
    expect(deleted.map((d) => d.agentId)).toEqual(["a1"]);
    expect(deleted[0]?.keys).toContain("GH_APP_PRIVATE_KEY");
  });

  it("does nothing when there are no legacy rows", async () => {
    const { prisma, deleted } = fakePrisma([], []);
    const r = await dropCoveredLegacyGitHubAppEnv({
      prisma,
      crypto: fakeCrypto,
      logger: quiet,
    });
    expect(r).toEqual({ dropped: [], skipped: [] });
    expect(deleted).toEqual([]);
  });

  it("a delete failure keeps that agent and continues with the next", async () => {
    const { prisma, deleted } = fakePrisma(
      [enc("a1", "GH_APP_ID", "1"), enc("a2", "GH_APP_ID", "2")],
      [
        { agentId: "a1", appId: "1" },
        { agentId: "a2", appId: "2" },
      ],
      "a1",
    );
    const r = await dropCoveredLegacyGitHubAppEnv({
      prisma,
      crypto: fakeCrypto,
      logger: quiet,
    });
    expect(r.skipped).toEqual([
      { agentId: "a1", reason: "delete failed: P1001" },
    ]);
    expect(deleted.map((d) => d.agentId)).toEqual(["a2"]);
  });
});
