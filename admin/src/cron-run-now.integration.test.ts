/**
 * admin/src/cron-run-now.integration.test.ts
 * CronRunNowService against a real Postgres (COS-42.1): cron lookup scoping
 * and the atomic stamp + audit-row write, including expiry of a superseded
 * pending request.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { CronRunNowService } from "./cron-run-now.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("CronRunNowService (integration)", () => {
  let prisma: PrismaClient;
  let service: CronRunNowService;
  let agentId: string;
  let otherAgentId: string;
  let cronId: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    service = new CronRunNowService(prisma);
    agentId = (
      await prisma.agent.create({
        data: { accountId: await defaultAccountId(prisma), name: "RunNowA" },
      })
    ).id;
    otherAgentId = (
      await prisma.agent.create({
        data: { accountId: await defaultAccountId(prisma), name: "RunNowB" },
      })
    ).id;
    cronId = (
      await prisma.agentCronJob.create({
        data: { agentId, name: "c", schedule: "* * * * *", prompt: "p" },
      })
    ).id;
  });

  afterEach(async () => {
    await prisma.agentCronRunRequest.deleteMany({
      where: { agentId: { in: [agentId, otherAgentId] } },
    });
    await prisma.agent.deleteMany({
      where: { id: { in: [agentId, otherAgentId] } },
    });
    await prisma.$disconnect();
  });

  describe("findCron", () => {
    it("returns the cron's id, agent and lockdown state — never the prompt", async () => {
      const cron = await service.findCron(agentId, cronId);
      expect(cron).toEqual({ id: cronId, agentId, lockdownDisabledAt: null });
      expect(cron).not.toHaveProperty("prompt");
    });

    it("surfaces lockdownDisabledAt when the lockdown disabled the cron", async () => {
      const at = new Date("2026-01-02T03:04:05.000Z");
      await prisma.agentCronJob.update({
        where: { id: cronId },
        data: { lockdownDisabledAt: at },
      });
      const cron = await service.findCron(agentId, cronId);
      expect(cron?.lockdownDisabledAt?.toISOString()).toBe(at.toISOString());
    });

    it("returns null for another agent's cron", async () => {
      expect(await service.findCron(otherAgentId, cronId)).toBeNull();
    });

    it("returns null for an unknown cron id", async () => {
      expect(await service.findCron(agentId, "no-such-cron")).toBeNull();
    });
  });

  describe("recordRequest", () => {
    it("stamps the cron and writes a requested audit row", async () => {
      const requestedAt = new Date("2026-03-04T05:06:07.000Z");
      const row = await service.recordRequest({
        cronId,
        agentId,
        requestedBy: "root",
        requestedAt,
      });

      expect(row).toMatchObject({
        cronId,
        agentId,
        requestedBy: "root",
        status: "requested",
        honouredRunId: null,
      });
      expect(row.requestedAt.toISOString()).toBe(requestedAt.toISOString());

      const job = await prisma.agentCronJob.findUniqueOrThrow({
        where: { id: cronId },
      });
      expect(job.runRequestedAt?.toISOString()).toBe(requestedAt.toISOString());
      expect(job.runRequestedBy).toBe("root");
    });

    it("expires a still-pending request when a newer one overwrites the stamp", async () => {
      const first = await service.recordRequest({
        cronId,
        agentId,
        requestedBy: "root",
        requestedAt: new Date("2026-03-04T05:00:00.000Z"),
      });
      const second = await service.recordRequest({
        cronId,
        agentId,
        requestedBy: "ops",
        requestedAt: new Date("2026-03-04T05:01:00.000Z"),
      });

      const rows = await prisma.agentCronRunRequest.findMany({
        where: { cronId },
      });
      const byId = new Map(rows.map((r) => [r.id, r.status]));
      expect(byId.get(first.id)).toBe("expired");
      expect(byId.get(second.id)).toBe("requested");

      const job = await prisma.agentCronJob.findUniqueOrThrow({
        where: { id: cronId },
      });
      expect(job.runRequestedBy).toBe("ops");
    });

    it("leaves non-pending rows untouched", async () => {
      const honoured = await prisma.agentCronRunRequest.create({
        data: {
          cronId,
          agentId,
          requestedBy: "root",
          requestedAt: new Date("2026-03-04T04:00:00.000Z"),
          status: "honoured",
        },
      });
      await service.recordRequest({
        cronId,
        agentId,
        requestedBy: "root",
        requestedAt: new Date("2026-03-04T05:00:00.000Z"),
      });
      const after = await prisma.agentCronRunRequest.findUniqueOrThrow({
        where: { id: honoured.id },
      });
      expect(after.status).toBe("honoured");
    });

    it("rolls back the audit row when the cron does not exist", async () => {
      await expect(
        service.recordRequest({
          cronId: "no-such-cron",
          agentId,
          requestedBy: "root",
          requestedAt: new Date(),
        }),
      ).rejects.toThrow();
      expect(
        await prisma.agentCronRunRequest.count({ where: { agentId } }),
      ).toBe(0);
    });
  });
});
