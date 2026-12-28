/**
 * admin/src/secrets-api.integration.test.ts
 * The secret store API against a real PostgreSQL DB, with real auth (session
 * cookies, admin and platform keys, DB agent tokens), the real caller-scope
 * resolver, strict AES-256-GCM crypto and the real audit middleware and
 * recorder: who may create, replace, delete, attach and choose delivery
 * (one test per denial), the agent-member scope for an agent's own secrets,
 * and that no response, audit row or log line carries a value.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountService } from "./accounts.ts";
import { makeSessionCookie } from "./admin-ui.fixtures.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import {
  callerScopeDepsFromServices,
  createCallerScopeResolver,
} from "./caller-scope.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { SecretStoreService } from "./secret-store.ts";
import { createSecretsApp } from "./secrets-api.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000012";
const SESSION_SECRET = "s".repeat(32);
const VALUE = "made-up-doohickey-value-7f3a";
const OWNER = "owner@doohickey.test";
const OTHER_OWNER = "owner@thingamajig.test";
const MEMBER = "member@doohickey.test";
const LONE_MEMBER = "lone-member@doohickey.test";
const ADMIN = "admin@doohickey.test";

type Caller =
  | "none"
  | "adminKey"
  | "adminSession"
  | "owner"
  | "otherOwner"
  | "member"
  | "loneMember"
  | "platformRead"
  | "platformOps"
  | "agentKey"
  | "runtimeToken"
  | "toolsToken";

describeOrSkip("secret store API", () => {
  let prisma: PrismaClient;
  let app: Hono;
  let acct: string;
  let otherAcct: string;
  let agentA: string; // MEMBER is a member of it
  let agentA2: string; // same account, MEMBER is not a member
  let runtimeToken: string;
  let toolsToken: string;
  let logged: string[];
  let spies: Array<{ mockRestore(): void }>;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    acct = (await prisma.account.create({ data: { name: "Doohickey Co" } })).id;
    otherAcct = (
      await prisma.account.create({ data: { name: "Thingamajig Co" } })
    ).id;
    await prisma.accountMember.createMany({
      data: [
        { accountId: acct, email: OWNER, role: "owner" },
        { accountId: acct, email: MEMBER, role: "member" },
        { accountId: acct, email: LONE_MEMBER, role: "member" },
        { accountId: otherAcct, email: OTHER_OWNER, role: "owner" },
      ],
    });
    agentA = (
      await prisma.agent.create({ data: { accountId: acct, name: "Doo A" } })
    ).id;
    agentA2 = (
      await prisma.agent.create({ data: { accountId: acct, name: "Doo B" } })
    ).id;
    const member = await prisma.accountMember.findUniqueOrThrow({
      where: { email: MEMBER },
    });
    await prisma.agentMember.create({
      data: { agentId: agentA, memberId: member.id },
    });
    const tokens = new AgentTokenService(prisma);
    runtimeToken = (await tokens.create(agentA, "rt", "runtime")).rawToken;
    toolsToken = (await tokens.create(agentA, "tl", "tools")).rawToken;

    const resolver = createCallerScopeResolver(
      callerScopeDepsFromServices({
        accountService: new AccountService(prisma),
        agentMemberService: new AgentMemberService(prisma),
      }),
    );
    const agentAccount = async (id: string) =>
      (
        await prisma.agent.findUnique({
          where: { id },
          select: { accountId: true },
        })
      )?.accountId;
    app = new Hono();
    app.use("*", auditContextMiddleware());
    app.use(
      "*",
      auditMiddleware({
        recorder: new AuditRecorder({
          prisma,
          log: (line) => logged.push(line),
          logError: (line) => logged.push(line),
        }),
        actions: AUDIT_ACTIONS,
        resolveAgentAccountId: agentAccount,
      }),
    );
    app.route(
      "/",
      createSecretsApp({
        secrets: new SecretStoreService(prisma, makeStrictTokenCrypto(KEY)),
        sessionSecret: SESSION_SECRET,
        adminApiKeys: parseAdminApiKeys(
          `root:tok-admin:*,ro:tok-read:platform.read,ops:tok-ops:platform.ops,bot:tok-agent:${agentA}`,
        ),
        isAdminSession: ({ email }) => email === ADMIN,
        agentTokenService: tokens,
        callerScopeResolver: resolver,
        getAgentAccountId: agentAccount,
      }),
    );

    logged = [];
    const capture =
      (_name: string) =>
      (...args: unknown[]) => {
        logged.push(args.map((a) => String(a)).join(" "));
      };
    spies = (["log", "warn", "error", "info"] as const).map((m) =>
      spyOn(console, m).mockImplementation(capture(m)),
    );
  });

  afterEach(async () => {
    for (const s of spies) s.mockRestore();
    // No log line written during the test carries a value.
    expect(logged.join("\n")).not.toContain(VALUE);
    const ids = [acct, otherAcct];
    const audit = await prisma.adminAuditEvent.findMany({
      where: { OR: [{ accountId: { in: ids } }, { agentId: agentA }] },
    });
    expect(JSON.stringify(audit)).not.toContain(VALUE);
    await prisma.adminAuditEvent.deleteMany({
      where: { OR: [{ accountId: { in: ids } }, { agentId: agentA }] },
    });
    await prisma.agent.deleteMany({ where: { accountId: { in: ids } } });
    await prisma.account.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  async function headers(caller: Caller): Promise<Record<string, string>> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    const bearer: Partial<Record<Caller, string>> = {
      adminKey: "tok-admin",
      platformRead: "tok-read",
      platformOps: "tok-ops",
      agentKey: "tok-agent",
      runtimeToken,
      toolsToken,
    };
    const emails: Partial<Record<Caller, string>> = {
      adminSession: ADMIN,
      owner: OWNER,
      otherOwner: OTHER_OWNER,
      member: MEMBER,
      loneMember: LONE_MEMBER,
    };
    if (bearer[caller]) h.Authorization = `Bearer ${bearer[caller]}`;
    const email = emails[caller];
    if (email) {
      h.Cookie = `admin_session=${await makeSessionCookie(
        SESSION_SECRET,
        `u-${caller}`,
        email,
        caller === "adminSession",
      )}`;
    }
    return h;
  }

  async function call(
    caller: Caller,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    return app.request(path, {
      method,
      headers: await headers(caller),
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
  }

  /** Every response body is checked for the value. */
  async function expectStatus(
    res: Response | Promise<Response>,
    status: number,
  ): Promise<unknown> {
    const r = await res;
    const text = await r.text();
    expect(text).not.toContain(VALUE);
    expect(r.status).toBe(status);
    return text ? JSON.parse(text) : null;
  }

  const secretsPath = () => `/accounts/${acct}/secrets`;

  async function createSecret(name = "DOO_TOKEN"): Promise<string> {
    const body = (await expectStatus(
      call("owner", "POST", secretsPath(), { name, value: VALUE }),
      201,
    )) as { id: string };
    return body.id;
  }

  async function attach(secretId: string, delivery = "broker") {
    return (await expectStatus(
      call("owner", "POST", `${secretsPath()}/${secretId}/attachments`, {
        agentId: agentA,
        delivery,
      }),
      201,
    )) as { id: string };
  }

  describe("account secrets: create", () => {
    it("admin key, admin session and the account owner may create", async () => {
      for (const [caller, name] of [
        ["adminKey", "K_ONE"],
        ["adminSession", "K_TWO"],
        ["owner", "K_THREE"],
      ] as const) {
        const body = (await expectStatus(
          call(caller, "POST", secretsPath(), { name, value: VALUE }),
          201,
        )) as { usage: unknown };
        expect(body.usage).toEqual({ agents: [], templates: [] });
      }
    });

    for (const [caller, status] of [
      ["none", 401],
      ["otherOwner", 403],
      ["member", 403],
      ["loneMember", 403],
      ["platformRead", 403],
      ["platformOps", 403],
      ["agentKey", 403],
      ["runtimeToken", 403],
      ["toolsToken", 403],
    ] as const) {
      it(`denies create to ${caller} (${status})`, async () => {
        await expectStatus(
          call(caller, "POST", secretsPath(), {
            name: "DENIED_TOKEN",
            value: VALUE,
          }),
          status,
        );
        expect(
          await prisma.accountSecret.count({ where: { accountId: acct } }),
        ).toBe(0);
      });
    }

    it("an owner cannot create in another account", async () => {
      await expectStatus(
        call("owner", "POST", `/accounts/${otherAcct}/secrets`, {
          name: "X_TOKEN",
          value: VALUE,
        }),
        403,
      );
    });
  });

  describe("account secrets: replace, delete and read", () => {
    for (const caller of ["adminKey", "adminSession"] as const) {
      it(`${caller} may replace, attach, choose delivery, detach and delete`, async () => {
        const id = await createSecret();
        await expectStatus(
          call(caller, "PUT", `${secretsPath()}/${id}`, { value: VALUE }),
          200,
        );
        const attachments = `${secretsPath()}/${id}/attachments`;
        const { id: attachmentId } = (await expectStatus(
          call(caller, "POST", attachments, { agentId: agentA }),
          201,
        )) as { id: string };
        const changed = (await expectStatus(
          call(caller, "PATCH", `${attachments}/${attachmentId}`, {
            delivery: "exposed",
          }),
          200,
        )) as { delivery: string };
        expect(changed.delivery).toBe("exposed");
        await expectStatus(
          call(caller, "DELETE", `${attachments}/${attachmentId}`),
          204,
        );
        await expectStatus(
          call(caller, "DELETE", `${secretsPath()}/${id}`),
          204,
        );
        expect(await prisma.accountSecret.count({ where: { id } })).toBe(0);
      });
    }

    for (const caller of [
      "otherOwner",
      "member",
      "platformOps",
      "agentKey",
      "runtimeToken",
      "toolsToken",
    ] as const) {
      it(`denies replace and delete to ${caller}`, async () => {
        const id = await createSecret();
        await expectStatus(
          call(caller, "PUT", `${secretsPath()}/${id}`, { value: VALUE }),
          403,
        );
        await expectStatus(
          call(caller, "DELETE", `${secretsPath()}/${id}?confirm=true`),
          403,
        );
        expect(await prisma.accountSecret.count({ where: { id } })).toBe(1);
      });
    }

    it("reads: owner and platform keys may list; members, other owners and agent tokens may not", async () => {
      await createSecret();
      for (const caller of ["owner", "platformRead", "adminKey"] as const) {
        const body = (await expectStatus(
          call(caller, "GET", secretsPath()),
          200,
        )) as { secrets: Array<{ name: string }> };
        expect(body.secrets.map((s) => s.name)).toEqual(["DOO_TOKEN"]);
      }
      for (const caller of [
        "member",
        "otherOwner",
        "agentKey",
        "runtimeToken",
        "toolsToken",
      ] as const) {
        await expectStatus(call(caller, "GET", secretsPath()), 403);
      }
    });

    it("the owner replaces and deletes; deleting a secret in use needs confirm", async () => {
      const id = await createSecret();
      await expectStatus(
        call("owner", "PUT", `${secretsPath()}/${id}`, {
          value: `${VALUE}-2`,
        }),
        200,
      );
      await attach(id);
      const refused = (await expectStatus(
        call("owner", "DELETE", `${secretsPath()}/${id}`),
        409,
      )) as { error: string };
      expect(refused.error).toContain("Doo A");
      await expectStatus(
        call("owner", "DELETE", `${secretsPath()}/${id}?confirm=true`),
        204,
      );
      const actions = (
        await prisma.adminAuditEvent.findMany({
          where: { accountId: acct, outcome: "success" },
          orderBy: { createdAt: "asc" },
        })
      ).map((r) => r.action);
      expect(actions).toEqual([
        "account.secret.create",
        "account.secret.replace",
        "account.secret.attach",
        "account.secret.delete",
      ]);
    });
  });

  describe("attachments and delivery", () => {
    for (const caller of [
      "member",
      "loneMember",
      "otherOwner",
      "platformOps",
      "agentKey",
      "runtimeToken",
      "toolsToken",
    ] as const) {
      it(`denies attach, delivery change and detach to ${caller}`, async () => {
        const id = await createSecret();
        await expectStatus(
          call(caller, "POST", `${secretsPath()}/${id}/attachments`, {
            agentId: agentA,
          }),
          403,
        );
        const att = await attach(id);
        await expectStatus(
          call(
            caller,
            "PATCH",
            `${secretsPath()}/${id}/attachments/${att.id}`,
            { delivery: "exposed" },
          ),
          403,
        );
        await expectStatus(
          call(
            caller,
            "DELETE",
            `${secretsPath()}/${id}/attachments/${att.id}`,
          ),
          403,
        );
        const row = await prisma.accountSecretAttachment.findUniqueOrThrow({
          where: { id: att.id },
        });
        expect(row.delivery).toBe("broker");
      });
    }

    it("the owner attaches, exposes and detaches; each step is audited with the delivery and no value", async () => {
      const id = await createSecret();
      const att = await attach(id);
      const patched = (await expectStatus(
        call("owner", "PATCH", `${secretsPath()}/${id}/attachments/${att.id}`, {
          delivery: "exposed",
        }),
        200,
      )) as { delivery: string };
      expect(patched.delivery).toBe("exposed");
      const listed = (await expectStatus(
        call("member", "GET", `/agents/${agentA}/secrets`),
        200,
      )) as { effective: Array<{ name: string; delivery: string }> };
      expect(listed.effective).toEqual([
        expect.objectContaining({ name: "DOO_TOKEN", delivery: "exposed" }),
      ]);
      await expectStatus(
        call("owner", "DELETE", `${secretsPath()}/${id}/attachments/${att.id}`),
        204,
      );
      const rows = await prisma.adminAuditEvent.findMany({
        where: { accountId: acct, outcome: "success" },
        orderBy: { createdAt: "asc" },
      });
      expect(rows.map((r) => r.action)).toEqual([
        "account.secret.create",
        "account.secret.attach",
        "account.secret.delivery",
        "account.secret.detach",
      ]);
      expect(rows[2]?.detail).toMatchObject({
        changed: { delivery: "exposed" },
      });
      expect(rows[1]?.agentId).toBe(agentA);
      expect(rows[0]?.detail).toMatchObject({ label: "DOO_TOKEN" });
    });

    it("an owner cannot change or detach another account's attachment through their own secret", async () => {
      const id = await createSecret();
      const att = await attach(id);
      const theirs = (await expectStatus(
        call("otherOwner", "POST", `/accounts/${otherAcct}/secrets`, {
          name: "THING_TOKEN",
          value: VALUE,
        }),
        201,
      )) as { id: string };
      const crossPath = `/accounts/${otherAcct}/secrets/${theirs.id}/attachments/${att.id}`;
      await expectStatus(
        call("otherOwner", "PATCH", crossPath, { delivery: "exposed" }),
        404,
      );
      await expectStatus(call("otherOwner", "DELETE", crossPath), 404);
      const row = await prisma.accountSecretAttachment.findUniqueOrThrow({
        where: { id: att.id },
      });
      expect(row.secretId).toBe(id);
      expect(row.delivery).toBe("broker");
    });

    it("refuses to expose a platform-only secret on attach and on delivery change", async () => {
      const id = await createSecret("ELEVENLABS_API_KEY");
      await expectStatus(
        call("owner", "POST", `${secretsPath()}/${id}/attachments`, {
          agentId: agentA,
          delivery: "exposed",
        }),
        422,
      );
      const att = await attach(id);
      await expectStatus(
        call("owner", "PATCH", `${secretsPath()}/${id}/attachments/${att.id}`, {
          delivery: "exposed",
        }),
        422,
      );
    });
  });

  describe("an agent's own secrets", () => {
    const own = (agentId: string, name = "OWN_TOKEN") =>
      `/agents/${agentId}/secrets/${name}`;

    it("members of the agent, the account owner and admins may set and delete", async () => {
      for (const caller of ["member", "owner", "adminKey"] as const) {
        const body = (await expectStatus(
          call(caller, "PUT", own(agentA), { value: VALUE }),
          200,
        )) as { name: string; delivery: string };
        expect(body).toMatchObject({ name: "OWN_TOKEN", delivery: "broker" });
        await expectStatus(call(caller, "DELETE", own(agentA)), 204);
      }
      const rows = await prisma.adminAuditEvent.findMany({
        where: { agentId: agentA, outcome: "success" },
      });
      expect(rows.filter((r) => r.action === "agent.secret.set")).toHaveLength(
        3,
      );
      expect(
        rows.filter((r) => r.action === "agent.secret.delete"),
      ).toHaveLength(3);
      expect(rows.every((r) => r.accountId === acct)).toBe(true);
    });

    for (const [caller, status] of [
      ["none", 401],
      ["loneMember", 403],
      ["otherOwner", 403],
      ["platformRead", 403],
      ["platformOps", 403],
      ["agentKey", 403],
      ["runtimeToken", 403],
      ["toolsToken", 403],
    ] as const) {
      it(`denies set and delete of own secrets to ${caller}`, async () => {
        await expectStatus(
          call("owner", "PUT", own(agentA, "KEPT_TOKEN"), { value: VALUE }),
          200,
        );
        await expectStatus(
          call(caller, "PUT", own(agentA), { value: VALUE }),
          status,
        );
        await expectStatus(
          call(caller, "DELETE", own(agentA, "KEPT_TOKEN")),
          status,
        );
        expect(
          (
            await prisma.agentSecret.findMany({ where: { agentId: agentA } })
          ).map((r) => r.name),
        ).toEqual(["KEPT_TOKEN"]);
      });
    }

    it("a member cannot manage secrets of an agent they are not a member of", async () => {
      await expectStatus(
        call("member", "PUT", own(agentA2), { value: VALUE }),
        403,
      );
      await expectStatus(
        call("member", "GET", `/agents/${agentA2}/secrets`),
        403,
      );
    });

    it("a member's own secret overrides an attached account secret; the member cannot expose a platform-only one", async () => {
      const id = await createSecret("SHARED_TOKEN");
      await attach(id, "exposed");
      await expectStatus(
        call("member", "PUT", own(agentA, "SHARED_TOKEN"), { value: VALUE }),
        200,
      );
      const listed = (await expectStatus(
        call("member", "GET", `/agents/${agentA}/secrets`),
        200,
      )) as {
        secrets: Array<{ name: string }>;
        effective: Array<{ name: string; source: string; delivery: string }>;
      };
      expect(listed.secrets.map((s) => s.name)).toEqual(["SHARED_TOKEN"]);
      expect(listed.effective).toEqual([
        expect.objectContaining({
          name: "SHARED_TOKEN",
          source: "agent",
          delivery: "broker",
          overrides: [id],
        }),
      ]);
      await expectStatus(
        call("member", "PUT", own(agentA, "SLACK_APP_TOKEN"), {
          value: VALUE,
          delivery: "exposed",
        }),
        422,
      );
    });

    it("a member replaces the value and the delivery of an existing secret; each change is audited without the value", async () => {
      const store = new SecretStoreService(prisma, makeStrictTokenCrypto(KEY));
      await expectStatus(
        call("member", "PUT", own(agentA), { value: VALUE }),
        200,
      );
      // Replace the value only: the delivery stays broker.
      const replaced = (await expectStatus(
        call("member", "PUT", own(agentA), { value: `${VALUE}-rotated` }),
        200,
      )) as { delivery: string };
      expect(replaced.delivery).toBe("broker");
      expect((await store.resolveAgentSecrets(agentA))[0]?.value).toBe(
        `${VALUE}-rotated`,
      );
      // Change the delivery only: the value stays.
      const exposed = (await expectStatus(
        call("member", "PUT", own(agentA), { delivery: "exposed" }),
        200,
      )) as { delivery: string };
      expect(exposed.delivery).toBe("exposed");
      expect(await store.resolveAgentSecrets(agentA)).toEqual([
        expect.objectContaining({
          name: "OWN_TOKEN",
          delivery: "exposed",
          value: `${VALUE}-rotated`,
        }),
      ]);
      // Neither a value nor a delivery; a delivery alone for a new name.
      await expectStatus(call("member", "PUT", own(agentA), {}), 422);
      await expectStatus(
        call("member", "PUT", own(agentA, "NEW_TOKEN"), { delivery: "broker" }),
        422,
      );
      // A brokered platform-only secret cannot be switched to exposed later.
      await expectStatus(
        call("member", "PUT", own(agentA, "SLACK_APP_TOKEN"), { value: VALUE }),
        200,
      );
      await expectStatus(
        call("member", "PUT", own(agentA, "SLACK_APP_TOKEN"), {
          delivery: "exposed",
        }),
        422,
      );
      expect(
        (
          await prisma.agentSecret.findUnique({
            where: {
              agentId_name: { agentId: agentA, name: "SLACK_APP_TOKEN" },
            },
          })
        )?.delivery,
      ).toBe("broker");
      const rows = await prisma.adminAuditEvent.findMany({
        where: { agentId: agentA, action: "agent.secret.set" },
        orderBy: { createdAt: "asc" },
      });
      const ok = rows.filter((r) => r.outcome === "success");
      expect(ok.map((r) => r.detail)).toEqual([
        expect.objectContaining({ label: "OWN_TOKEN", keys: ["value"] }),
        expect.objectContaining({ label: "OWN_TOKEN", keys: ["value"] }),
        expect.objectContaining({
          label: "OWN_TOKEN",
          changed: { delivery: "exposed" },
        }),
        expect.objectContaining({ label: "SLACK_APP_TOKEN", keys: ["value"] }),
      ]);
    });

    it("agent tokens may read names only", async () => {
      await expectStatus(
        call("owner", "PUT", own(agentA), { value: VALUE }),
        200,
      );
      const body = (await expectStatus(
        call("toolsToken", "GET", `/agents/${agentA}/secrets`),
        200,
      )) as { secrets: Array<{ name: string }> };
      expect(body.secrets.map((s) => s.name)).toEqual(["OWN_TOKEN"]);
    });
  });

  describe("no value in any response, audit row or log line", () => {
    it("validation and conflict errors never echo the value", async () => {
      await expectStatus(
        call("owner", "POST", secretsPath(), {
          name: "bad name",
          value: VALUE,
        }),
        422,
      );
      await expectStatus(
        call("owner", "POST", secretsPath(), { name: 7, value: VALUE }),
        400,
      );
      await expectStatus(
        call("owner", "POST", secretsPath(), {
          name: "LONG_TOKEN",
          value: `${VALUE}${"z".repeat(70_000)}`,
        }),
        422,
      );
      await expectStatus(
        call("owner", "POST", secretsPath(), `{"name":"X","value":"${VALUE}"`),
        400,
      );
      await createSecret();
      await expectStatus(
        call("owner", "POST", secretsPath(), {
          name: "DOO_TOKEN",
          value: VALUE,
        }),
        409,
      );
      await expectStatus(
        call("member", "PUT", `/agents/${agentA}/secrets/lower`, {
          value: VALUE,
        }),
        422,
      );
      // Denied attempts are audited too, without the value (afterEach checks).
      await expectStatus(
        call("member", "POST", secretsPath(), {
          name: "MEMBER_TOKEN",
          value: VALUE,
        }),
        403,
      );
      const denied = await prisma.adminAuditEvent.count({
        where: { accountId: acct, outcome: { not: "success" } },
      });
      expect(denied).toBeGreaterThan(0);
    });

    it("reads never carry the value or its ciphertext", async () => {
      const id = await createSecret();
      await attach(id);
      const row = await prisma.accountSecret.findUniqueOrThrow({
        where: { id },
      });
      for (const path of [
        secretsPath(),
        `${secretsPath()}/${id}`,
        `/agents/${agentA}/secrets`,
      ]) {
        const res = await call("adminKey", "GET", path);
        const text = await res.text();
        expect(res.status).toBe(200);
        expect(text).not.toContain(VALUE);
        expect(text).not.toContain(row.valueEncrypted);
      }
    });
  });
});
