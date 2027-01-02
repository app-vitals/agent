/**
 * chat/src/token-service.integration.test.ts
 * Integration tests for ChatTokenService — Prisma-backed CRUD for scoped tokens.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_CHAT to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { createChatServiceApp } from "./app.ts";
import { FixedClock } from "./clock.ts";
import { MessageService } from "./message-service.ts";
import { createPrismaClient } from "./prisma-client.ts";
import { ThreadService } from "./thread-service.ts";
import { ChatTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_CHAT;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createPrismaClient(TEST_DB as string);
}

describeOrSkip("ChatTokenService (integration)", () => {
  let prisma: PrismaClient;
  let service: ChatTokenService;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.chatToken.deleteMany();
    service = new ChatTokenService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  // ─── create() ───────────────────────────────────────────────────────────────

  describe("create()", () => {
    it("persists a token with defaults when optional fields are omitted", async () => {
      const { token, rawToken } = await service.create();

      expect(rawToken).toMatch(/^[0-9a-f]{64}$/);
      const read = await prisma.chatToken.findUnique({
        where: { id: token.id },
      });
      expect(read).not.toBeNull();
      expect(read?.label).toBeNull();
      expect(read?.agentId).toBeNull();
      expect(read?.revokedAt).toBeNull();
      expect(read?.token).not.toBe(rawToken);
    });

    it("persists a token with label and agentId populated", async () => {
      const { token } = await service.create("ci token", "agent-1");

      const read = await prisma.chatToken.findUnique({
        where: { id: token.id },
      });
      expect(read?.label).toBe("ci token");
      expect(read?.agentId).toBe("agent-1");
    });

    it("rejects a null or empty agentId and writes nothing", async () => {
      for (const agentId of [null, ""]) {
        await expect(
          service.create("label", agentId as unknown as string),
        ).rejects.toThrow("agentId must be a non-empty string");
      }
      expect(await prisma.chatToken.count()).toBe(0);
    });

    it("generates a distinct raw token and hash on every call", async () => {
      const first = await service.create();
      const second = await service.create();

      expect(first.rawToken).not.toBe(second.rawToken);
      expect(first.token.token).not.toBe(second.token.token);
    });
  });

  // ─── validate() ─────────────────────────────────────────────────────────────

  describe("validate()", () => {
    it("returns id and agentId for a valid, non-revoked token", async () => {
      const { token, rawToken } = await service.create("label", "agent-1");

      const result = await service.validate(rawToken);
      expect(result).toEqual({ id: token.id, agentId: "agent-1" });
    });

    it("returns null for an unknown raw token", async () => {
      const result = await service.validate("does-not-exist");
      expect(result).toBeNull();
    });

    it("returns null for an empty raw token", async () => {
      const result = await service.validate("");
      expect(result).toBeNull();
    });

    it("returns null for a revoked token", async () => {
      const { token, rawToken } = await service.create();
      await service.revoke(token.id);

      const result = await service.validate(rawToken);
      expect(result).toBeNull();
    });
  });

  // ─── revoke() ───────────────────────────────────────────────────────────────

  describe("revoke()", () => {
    it("sets revokedAt via the injected clock", async () => {
      const clock = FixedClock(new Date("2026-05-01T10:00:00Z"));
      const svc = new ChatTokenService(prisma, clock);
      const { token } = await svc.create();

      const revoked = await svc.revoke(token.id);
      expect(revoked?.revokedAt).toEqual(new Date("2026-05-01T10:00:00Z"));
    });

    it("returns null for a nonexistent id", async () => {
      const result = await service.revoke("nonexistent-id");
      expect(result).toBeNull();
    });
  });

  // ─── update() ───────────────────────────────────────────────────────────────

  describe("update()", () => {
    it("partial update only touches the fields passed", async () => {
      const { token } = await service.create("original", "agent-1");

      const updated = await service.update(token.id, { label: "renamed" });

      expect(updated?.label).toBe("renamed");
      expect(updated?.agentId).toBe("agent-1");
    });

    it("leaves label unchanged on an agentId-only update", async () => {
      const { token } = await service.create("original", "agent-1");

      const updated = await service.update(token.id, { agentId: "agent-2" });

      expect(updated?.label).toBe("original");
      expect(updated?.agentId).toBe("agent-2");
    });

    it("treats a key with an undefined value as not sent", async () => {
      const { token } = await service.create("has label", "agent-1");

      const updated = await service.update(token.id, {
        label: undefined,
        agentId: undefined,
      });

      expect(updated?.label).toBe("has label");
      expect(updated?.agentId).toBe("agent-1");
    });

    it("rejects a null, non-string or empty agentId and writes nothing", async () => {
      const { token } = await service.create("original", "agent-1");

      for (const agentId of [null, 7, ""]) {
        await expect(
          service.update(token.id, {
            label: "renamed",
            agentId: agentId as unknown as string,
          }),
        ).rejects.toThrow("agentId must be a non-empty string");
      }

      const read = await prisma.chatToken.findUnique({
        where: { id: token.id },
      });
      expect(read?.label).toBe("original");
      expect(read?.agentId).toBe("agent-1");
    });

    it("returns null for a nonexistent id", async () => {
      const result = await service.update("nonexistent-id", { label: "x" });
      expect(result).toBeNull();
    });

    it("throws when updating an already-revoked token", async () => {
      const { token } = await service.create();
      await service.revoke(token.id);

      await expect(service.update(token.id, { label: "new" })).rejects.toThrow(
        "token is revoked",
      );
    });
  });

  // ─── list() ─────────────────────────────────────────────────────────────────

  describe("list()", () => {
    it("returns tokens ordered by createdAt asc", async () => {
      const first = await prisma.chatToken.create({
        data: { token: "hash-1", createdAt: new Date("2026-01-01T00:00:00Z") },
      });
      const second = await prisma.chatToken.create({
        data: { token: "hash-2", createdAt: new Date("2026-01-02T00:00:00Z") },
      });

      const tokens = await service.list();
      expect(tokens.map((t) => t.id)).toEqual([first.id, second.id]);
    });

    it("never exposes the raw token value — only the persisted hash", async () => {
      const { token, rawToken } = await service.create();

      const [listed] = await service.list();
      expect(listed.id).toBe(token.id);
      expect(listed.token).not.toBe(rawToken);
    });
  });

  // ─── seed() ─────────────────────────────────────────────────────────────────

  describe("seed()", () => {
    it("upserts a hashed admin token that validates via the raw value", async () => {
      await service.seed("bootstrap-raw-token");

      const result = await service.validate("bootstrap-raw-token");
      expect(result).not.toBeNull();
      expect(result?.agentId).toBeNull();
    });

    it("is idempotent — seeding the same raw token twice does not duplicate rows", async () => {
      await service.seed("bootstrap-raw-token");
      await service.seed("bootstrap-raw-token");

      const tokens = await service.list();
      expect(tokens.length).toBe(1);
    });

    it("no-ops when rawToken is empty", async () => {
      await service.seed("");

      const tokens = await service.list();
      expect(tokens.length).toBe(0);
    });

    const NOW = new Date("2026-05-01T10:00:00Z");

    function clockedService(): ChatTokenService {
      return new ChatTokenService(prisma, FixedClock(NOW));
    }

    async function rows() {
      return prisma.chatToken.findMany({ orderBy: { token: "asc" } });
    }

    it("revokes the previous seed token when the value is replaced", async () => {
      const svc = clockedService();
      expect(await svc.seed("seed-a")).toBe(0);

      expect(await svc.seed("seed-b")).toBe(1);

      expect(await svc.validate("seed-a")).toBeNull();
      expect(await svc.validate("seed-b")).not.toBeNull();
      const revoked = (await svc.list()).filter((t) => t.revokedAt !== null);
      expect(revoked.map((t) => t.revokedAt)).toEqual([NOW]);
    });

    it("revives an earlier value when switched back to it", async () => {
      await service.seed("seed-a");
      await service.seed("seed-b");

      expect(await service.seed("seed-a")).toBe(1);

      expect(await service.validate("seed-a")).not.toBeNull();
      expect(await service.validate("seed-b")).toBeNull();
      expect(await prisma.chatToken.count()).toBe(2);
    });

    it("revokes nothing when the value is empty or unset", async () => {
      await service.seed("seed-a");

      expect(await service.seed("")).toBe(0);
      expect(await service.seed(undefined as unknown as string)).toBe(0);

      expect(await service.validate("seed-a")).not.toBeNull();
    });

    it("leaves other labels and already-revoked rows untouched", async () => {
      const earlier = new Date("2026-01-01T00:00:00Z");
      const labelled = await service.create("ci token");
      const unlabelled = await service.create(undefined, "agent-1");
      const old = await prisma.chatToken.create({
        data: { token: "old-hash", label: "seed", revokedAt: earlier },
      });
      const otherRevoked = await prisma.chatToken.create({
        data: { token: "other-hash", label: "ci", revokedAt: earlier },
      });

      expect(await clockedService().seed("seed-a")).toBe(0);

      expect(await service.validate(labelled.rawToken)).not.toBeNull();
      expect(await service.validate(unlabelled.rawToken)).not.toBeNull();
      for (const { id } of [old, otherRevoked]) {
        const read = await prisma.chatToken.findUnique({ where: { id } });
        expect(read?.revokedAt).toEqual(earlier);
      }
    });

    it("throws and writes nothing when the value belongs to another label or an agent", async () => {
      await service.seed("seed-a");
      const conflicts = [
        await service.create("ci token"),
        await service.create(),
        await service.create("seed", "agent-1"),
      ];
      // A revoked conflicting row must not be revived either.
      const revoked = await service.create("old ci");
      await service.revoke(revoked.token.id);
      conflicts.push(revoked);
      const before = await rows();

      for (const { rawToken, token } of conflicts) {
        const err = await service.seed(rawToken).then(
          () => null,
          (e: Error) => e,
        );
        expect(err?.message).toContain("CHAT_SEED_ADMIN_TOKEN");
        for (const secret of [rawToken, token.token, token.id]) {
          expect(err?.message).not.toContain(secret);
        }
      }

      expect(await rows()).toEqual(before);
    });

    it("gets HTTP 401 for the old token and 200 for the new one after replacement", async () => {
      const app = createChatServiceApp({
        tokenService: service,
        threadService: new ThreadService(prisma),
        messageService: new MessageService(prisma),
      });
      const status = async (raw: string) =>
        (
          await app.request("/tokens", {
            headers: { Authorization: `Bearer ${raw}` },
          })
        ).status;

      await service.seed("seed-a");
      expect(await status("seed-a")).toBe(200);

      await service.seed("seed-b");

      expect(await status("seed-a")).toBe(401);
      expect(await status("seed-b")).toBe(200);
    });
  });
});
