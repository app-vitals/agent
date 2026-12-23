/**
 * chat/src/message-service-claim-next.integration.test.ts
 * Integration tests for MessageService.claimNext() — the cross-thread claim
 * used by the agent's chat poll loop. Exercises the real Postgres locking:
 * concurrent claims from separate clients (stand-ins for separate replicas),
 * per-thread ordering, and the progress phase a running reply reports.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_CHAT to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { MessageService } from "./message-service.ts";
import { createPrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_CHAT;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  return createPrismaClient(TEST_DB as string);
}

const AGENT = "agent-claim-next";

async function createThread(
  prisma: PrismaClient,
  opts: { agentId?: string; kind?: string; updatedAt?: Date } = {},
): Promise<string> {
  const thread = await prisma.thread.create({
    data: { agentId: opts.agentId ?? AGENT, kind: opts.kind ?? null },
  });
  if (opts.updatedAt) {
    // updatedAt is @updatedAt-managed; force an explicit value with raw SQL.
    await prisma.$executeRaw`UPDATE "Thread" SET "updatedAt" = ${opts.updatedAt} WHERE id = ${thread.id}`;
  }
  return thread.id;
}

async function userMessage(
  prisma: PrismaClient,
  threadId: string,
  body: string,
  createdAt: Date,
): Promise<string> {
  const m = await prisma.message.create({
    data: { threadId, role: "user", body, createdAt },
  });
  return m.id;
}

describeOrSkip("MessageService.claimNext (integration)", () => {
  let prisma: PrismaClient;
  let service: MessageService;
  const extraClients: PrismaClient[] = [];

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.message.deleteMany();
    await prisma.thread.deleteMany();
    service = new MessageService(prisma);
  });

  afterEach(async () => {
    await Promise.all(extraClients.splice(0).map((c) => c.$disconnect()));
    await prisma.$disconnect();
  });

  /** A second service on its own connection pool — a separate replica. */
  function replica(): MessageService {
    const client = makePrisma();
    extraClients.push(client);
    return new MessageService(client);
  }

  it("returns null when the agent has no queued user message", async () => {
    await createThread(prisma);
    expect(await service.claimNext(AGENT, AGENT)).toBeNull();
  });

  it("claims the oldest queued user message across all the agent's threads and returns the thread id and kind", async () => {
    const t1 = await createThread(prisma);
    const t2 = await createThread(prisma, { kind: "ask" });
    await userMessage(prisma, t1, "newer", new Date("2026-01-02T00:00:00Z"));
    const older = await userMessage(
      prisma,
      t2,
      "older",
      new Date("2026-01-01T00:00:00Z"),
    );

    const result = await service.claimNext(AGENT, "worker-1");

    expect(result?.message.id).toBe(older);
    expect(result?.message.claimed).toBe(true);
    expect(result?.message.claimedBy).toBe("worker-1");
    expect(result?.thread).toEqual({ id: t2, kind: "ask" });
  });

  it("ignores other agents' threads, assistant messages and claimed messages", async () => {
    const other = await createThread(prisma, { agentId: "someone-else" });
    await userMessage(prisma, other, "not mine", new Date("2026-01-01"));
    const mine = await createThread(prisma);
    await prisma.message.create({
      data: { threadId: mine, role: "assistant", body: "a" },
    });

    expect(await service.claimNext(AGENT, AGENT)).toBeNull();
  });

  it("claims a message in a thread outside the agent's 50 most recently updated", async () => {
    const stale = await createThread(prisma, {
      updatedAt: new Date("2020-01-01T00:00:00Z"),
    });
    for (let i = 0; i < 55; i++) await createThread(prisma);
    const queued = await userMessage(
      prisma,
      stale,
      "buried",
      new Date("2026-01-01T00:00:00Z"),
    );

    const result = await service.claimNext(AGENT, AGENT);
    expect(result?.message.id).toBe(queued);
    expect(result?.thread.id).toBe(stale);
  });

  it("skips a thread that has a claimed, unanswered message, then answers its queue in order", async () => {
    const t = await createThread(prisma);
    const first = await userMessage(prisma, t, "1", new Date("2026-01-01"));
    const second = await userMessage(prisma, t, "2", new Date("2026-01-02"));

    const a = await service.claimNext(AGENT, AGENT);
    expect(a?.message.id).toBe(first);
    // The second message must wait until the first is answered.
    expect(await service.claimNext(AGENT, AGENT)).toBeNull();

    await service.reply(first, { body: "answer 1" });
    const b = await service.claimNext(AGENT, AGENT);
    expect(b?.message.id).toBe(second);
  });

  it("moves on to another thread while one thread's reply is in flight", async () => {
    const tA = await createThread(prisma);
    const tB = await createThread(prisma);
    const a1 = await userMessage(prisma, tA, "a1", new Date("2026-01-01"));
    await userMessage(prisma, tA, "a2", new Date("2026-01-02"));
    const b1 = await userMessage(prisma, tB, "b1", new Date("2026-01-03"));

    expect((await service.claimNext(AGENT, AGENT))?.message.id).toBe(a1);
    expect((await service.claimNext(AGENT, AGENT))?.message.id).toBe(b1);
    expect(await service.claimNext(AGENT, AGENT)).toBeNull();
  });

  it("never hands the same message — or two messages of one thread — to concurrent replicas", async () => {
    const t = await createThread(prisma);
    await userMessage(prisma, t, "1", new Date("2026-01-01"));
    await userMessage(prisma, t, "2", new Date("2026-01-02"));

    const replicas = Array.from({ length: 6 }, () => replica());
    const results = await Promise.all(
      replicas.map((r) => r.claimNext(AGENT, AGENT)),
    );

    const claimed = results.filter((r) => r !== null);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.message.body).toBe("1");
    const rows = await prisma.message.findMany({
      where: { threadId: t, claimed: true },
    });
    expect(rows).toHaveLength(1);
  });

  it("spreads concurrent claims over distinct threads with no duplicates", async () => {
    const threads: string[] = [];
    for (let i = 0; i < 8; i++) {
      const t = await createThread(prisma);
      threads.push(t);
      await userMessage(prisma, t, `q${i}-1`, new Date(2026, 0, 1, 0, i));
      await userMessage(prisma, t, `q${i}-2`, new Date(2026, 0, 2, 0, i));
    }

    const replicas = Array.from({ length: 12 }, () => replica());
    const results = await Promise.all(
      replicas.map((r) => r.claimNext(AGENT, AGENT)),
    );
    const claimed = results.filter((r) => r !== null);

    // Exactly one message per thread (the first), never the second.
    expect(claimed).toHaveLength(8);
    const ids = claimed.map((r) => r?.message.id);
    expect(new Set(ids).size).toBe(8);
    const claimedThreads = claimed.map((r) => r?.thread.id);
    expect(new Set(claimedThreads).size).toBe(8);
    for (const r of claimed) expect(r?.message.body.endsWith("-1")).toBe(true);
  });

  it("records a running reply's progress phase, which changes as the run advances", async () => {
    const t = await createThread(prisma);
    await userMessage(prisma, t, "q", new Date("2026-01-01"));

    const claimed = await service.claimNext(AGENT, AGENT);
    const id = claimed?.message.id as string;

    await service.heartbeat(id, AGENT, "starting");
    const first = await service.findById(id);
    expect(first?.progressPhase).toBe("starting");

    await service.heartbeat(id, AGENT, "reading");
    const second = await service.findById(id);
    expect(second?.progressPhase).toBe("reading");
    expect(second?.progressSeq).toBeGreaterThan(first?.progressSeq ?? 0);
  });
});
