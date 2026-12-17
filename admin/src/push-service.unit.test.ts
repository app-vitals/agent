/**
 * admin/src/push-service.unit.test.ts
 * Unit tests for PushService orchestration: watcher → subscription lookup,
 * per-subscription detail resolution, fan-out, and immediate pruning of the
 * subscriptions the sender reports gone. All doubles are injected (no globals,
 * no real Prisma, no real network).
 */

import { describe, expect, it } from "bun:test";
import type { PushSubscriptionLike } from "./push-sender.ts";
import { PushService } from "./push-service.ts";

const unusedFetch = (async () =>
  new Response(null, { status: 201 })) as unknown as typeof fetch;

const vapid = {
  publicKey:
    "BAl-hYOXgpZwx-qqRoAapu5iSeHrlcJdy89wjv1NyctfsYSyGKCVO97vvlOVR4h61MROU8CZLAxzQEj8vIFsTaI",
  privateKey: "Sl9AT1gAl_yFgHlTToZkarQRWNYHVTAviDf5osjxXN0",
  subject: "mailto:ops@example.com",
};

const P256DH =
  "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const AUTH = "BTBZMqHH6r4Tts7J_aSIgg";

interface Row {
  id: string;
  userEmail: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  detailOptIn: string;
}

// Member ids equal emails in these doubles: the injected lookup maps an email
// to itself, and a "member" exists for every email except nobody@x.com.
const lookup = {
  findIdByEmail: async (email: string) =>
    email === "nobody@x.com" ? null : { id: email },
};

function makeService(
  prisma: never,
  vapidConfig: typeof vapid,
  fetchImpl: typeof fetch,
  maxDetail: string,
) {
  return new PushService(prisma, vapidConfig, fetchImpl, maxDetail, lookup);
}

function fakePrisma(watchers: string[], subs: Row[]) {
  const deleted: string[] = [];
  const prisma = {
    chatThreadWatch: {
      findMany: async () => watchers.map((email) => ({ memberId: email })),
    },
    pushSubscription: {
      findMany: async ({ where }: { where: { memberId: { in: string[] } } }) =>
        subs
          .filter((s) => where.memberId.in.includes(s.userEmail))
          .map((s) => ({ ...s, memberId: s.userEmail })),
      deleteMany: async ({
        where,
      }: {
        where: { endpoint: { in: string[] } };
      }) => {
        deleted.push(...where.endpoint.in);
        return { count: where.endpoint.in.length };
      },
    },
  };
  return { prisma, deleted };
}

describe("PushService.notifyThreadReply", () => {
  it("fans out to every watcher's subscription and prunes the gone ones", async () => {
    const { prisma, deleted } = fakePrisma(
      ["a@x.com", "b@x.com"],
      [
        {
          id: "1",
          userEmail: "a@x.com",
          endpoint: "https://push/ok",
          p256dh: P256DH,
          auth: AUTH,
          detailOptIn: "title",
        },
        {
          id: "2",
          userEmail: "b@x.com",
          endpoint: "https://push/gone",
          p256dh: P256DH,
          auth: AUTH,
          detailOptIn: "generic",
        },
      ],
    );
    const sent: Array<{ sub: PushSubscriptionLike; payload: string }> = [];
    const fetchImpl = (async (url: string) => {
      sent.push({
        sub: { endpoint: url } as PushSubscriptionLike,
        payload: "",
      });
      return new Response(null, {
        status: url.endsWith("/gone") ? 410 : 201,
      });
    }) as unknown as typeof fetch;

    const service = makeService(prisma as never, vapid, fetchImpl, "title");
    const result = await service.notifyThreadReply({
      threadId: "thr_1",
      agentId: "agt_1",
      title: "Fix the thing",
      preview: "the reply text",
    });

    expect(sent.length).toBe(2);
    expect(result.delivered).toBe(1);
    expect(deleted).toEqual(["https://push/gone"]);
  });

  it("is a no-op (no send) when the thread has no watchers", async () => {
    const { prisma, deleted } = fakePrisma([], []);
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const service = makeService(prisma as never, vapid, fetchImpl, "title");
    const result = await service.notifyThreadReply({
      threadId: "thr_x",
      agentId: "agt_x",
      title: "t",
      preview: "p",
    });
    expect(called).toBe(0);
    expect(result.delivered).toBe(0);
    expect(deleted).toEqual([]);
  });

  it("dedupes watchers by memberId", async () => {
    const prisma = {
      chatThreadWatch: {
        findMany: async () => [
          { memberId: "a@x.com" },
          { memberId: "a@x.com" },
        ],
      },
      pushSubscription: {
        findMany: async ({
          where,
        }: {
          where: { memberId: { in: string[] } };
        }) => {
          expect(where.memberId.in).toEqual(["a@x.com"]);
          return [];
        },
        deleteMany: async () => ({ count: 0 }),
      },
    };
    const service = makeService(prisma as never, vapid, unusedFetch, "title");
    expect(await service.resolveLevelsForThread("thr_1")).toEqual([]);
  });

  it("caps each subscription's detail at the operator ceiling", async () => {
    // Ceiling = generic; a subscription opted into preview still gets generic.
    const { prisma } = fakePrisma(
      ["a@x.com"],
      [
        {
          id: "1",
          userEmail: "a@x.com",
          endpoint: "https://push/ok",
          p256dh: P256DH,
          auth: AUTH,
          detailOptIn: "preview",
        },
      ],
    );
    const bodies: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      // Decrypt isn't feasible here; assert instead via the effective level the
      // service exposes for auditing.
      bodies.push(String(init.method));
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const service = makeService(prisma as never, vapid, fetchImpl, "generic");
    const levels = await service.resolveLevelsForThread("thr_1");
    expect(levels).toEqual(["generic"]);
  });
});

describe("PushService.sendToUsers", () => {
  it("fans out to given emails' subscriptions, groups by detail level, sends, and prunes gone endpoints", async () => {
    const { prisma, deleted } = fakePrisma(
      [],
      [
        {
          id: "1",
          userEmail: "a@x.com",
          endpoint: "https://push/ok",
          p256dh: P256DH,
          auth: AUTH,
          detailOptIn: "title",
        },
        {
          id: "2",
          userEmail: "b@x.com",
          endpoint: "https://push/gone",
          p256dh: P256DH,
          auth: AUTH,
          detailOptIn: "generic",
        },
      ],
    );
    const sent: Array<{ url: string; payload: unknown }> = [];
    const fetchImpl = (async (url: string) => {
      sent.push({ url, payload: "" });
      return new Response(null, {
        status: url.endsWith("/gone") ? 410 : 201,
      });
    }) as unknown as typeof fetch;

    const service = makeService(prisma as never, vapid, fetchImpl, "title");
    const result = await service.sendToUsers(["a@x.com", "b@x.com"], (level) =>
      JSON.stringify({ level }),
    );

    expect(sent.length).toBe(2);
    expect(result.delivered).toBe(1);
    expect(result.pruned).toBe(1);
    expect(deleted).toEqual(["https://push/gone"]);
  });

  it("returns { delivered: 0, pruned: 0 } when no subscriptions match", async () => {
    const { prisma } = fakePrisma([], []);
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const service = makeService(prisma as never, vapid, fetchImpl, "title");
    const result = await service.sendToUsers(["nobody@x.com"], () => "{}");

    expect(called).toBe(0);
    expect(result).toEqual({ delivered: 0, pruned: 0 });
  });
});

// A fetchImpl is required by the PushService constructor but unused by the
// write-path methods under test below (recordWatch/subscribe/unsubscribe
// never touch PushSender).
describe("PushService.recordWatch", () => {
  it("upserts a ChatThreadWatch row scoped to memberId+threadId", async () => {
    const calls: unknown[] = [];
    const prisma = {
      chatThreadWatch: {
        findMany: async () => [],
        upsert: async (args: unknown) => {
          calls.push(args);
          return { id: "w1" };
        },
      },
      pushSubscription: {
        findMany: async () => [],
        deleteMany: async () => ({ count: 0 }),
      },
    };
    const service = makeService(prisma as never, vapid, unusedFetch, "title");
    await service.recordWatch("a@x.com", "agt_1", "thr_1");

    expect(calls).toEqual([
      {
        where: {
          memberId_threadId: { memberId: "a@x.com", threadId: "thr_1" },
        },
        create: {
          threadId: "thr_1",
          agentId: "agt_1",
          memberId: "a@x.com",
        },
        update: { agentId: "agt_1" },
      },
    ]);
  });

  it("is a no-op when the chatThreadWatch model is absent (migration not applied)", async () => {
    const prisma = {
      pushSubscription: {
        findMany: async () => [],
        deleteMany: async () => ({ count: 0 }),
      },
    };
    const service = makeService(prisma as never, vapid, unusedFetch, "title");
    await expect(
      service.recordWatch("a@x.com", "agt_1", "thr_1"),
    ).resolves.toBeUndefined();
  });

  it("swallows an upsert failure and never throws into the caller", async () => {
    const prisma = {
      chatThreadWatch: {
        findMany: async () => [],
        upsert: async () => {
          throw new Error("db down");
        },
      },
      pushSubscription: {
        findMany: async () => [],
        deleteMany: async () => ({ count: 0 }),
      },
    };
    const service = makeService(prisma as never, vapid, unusedFetch, "title");
    await expect(
      service.recordWatch("a@x.com", "agt_1", "thr_1"),
    ).resolves.toBeUndefined();
  });
});

describe("PushService.subscribe", () => {
  it("upserts the subscription and returns ok:true", async () => {
    const calls: unknown[] = [];
    const prisma = {
      chatThreadWatch: { findMany: async () => [] },
      pushSubscription: {
        findMany: async () => [],
        deleteMany: async () => ({ count: 0 }),
        upsert: async (args: unknown) => {
          calls.push(args);
          return { id: "sub_1" };
        },
      },
    };
    const service = makeService(prisma as never, vapid, unusedFetch, "title");
    const result = await service.subscribe(
      "a@x.com",
      "https://push/ok",
      P256DH,
      AUTH,
    );

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        where: { endpoint: "https://push/ok" },
        create: {
          memberId: "a@x.com",
          endpoint: "https://push/ok",
          p256dh: P256DH,
          auth: AUTH,
        },
        update: {
          memberId: "a@x.com",
          p256dh: P256DH,
          auth: AUTH,
        },
      },
    ]);
  });

  it("returns reason:no_member and stores nothing when the email has no member record", async () => {
    const calls: unknown[] = [];
    const prisma = {
      chatThreadWatch: { findMany: async () => [] },
      pushSubscription: {
        findMany: async () => [],
        deleteMany: async () => ({ count: 0 }),
        upsert: async (args: unknown) => {
          calls.push(args);
          return { id: "sub_1" };
        },
      },
    };
    const service = makeService(prisma as never, vapid, unusedFetch, "title");
    const result = await service.subscribe(
      "nobody@x.com",
      "https://push/ok",
      P256DH,
      AUTH,
    );
    expect(result).toEqual({ ok: false, reason: "no_member" });
    expect(calls).toEqual([]);
  });

  it("returns reason:unavailable when the pushSubscription model is absent", async () => {
    const prisma = {
      chatThreadWatch: { findMany: async () => [] },
    };
    const service = makeService(prisma as never, vapid, unusedFetch, "title");
    const result = await service.subscribe(
      "a@x.com",
      "https://push/ok",
      P256DH,
      AUTH,
    );
    expect(result).toEqual({ ok: false, reason: "unavailable" });
  });

  it("returns reason:store_failed when the upsert throws", async () => {
    const prisma = {
      chatThreadWatch: { findMany: async () => [] },
      pushSubscription: {
        findMany: async () => [],
        deleteMany: async () => ({ count: 0 }),
        upsert: async () => {
          throw new Error("db down");
        },
      },
    };
    const service = makeService(prisma as never, vapid, unusedFetch, "title");
    const result = await service.subscribe(
      "a@x.com",
      "https://push/ok",
      P256DH,
      AUTH,
    );
    expect(result).toEqual({ ok: false, reason: "store_failed" });
  });
});

describe("PushService.unsubscribe", () => {
  it("deletes the subscription scoped to endpoint+memberId and returns ok:true", async () => {
    const calls: unknown[] = [];
    const prisma = {
      chatThreadWatch: { findMany: async () => [] },
      pushSubscription: {
        findMany: async () => [],
        deleteMany: async (args: unknown) => {
          calls.push(args);
          return { count: 1 };
        },
      },
    };
    const service = makeService(prisma as never, vapid, unusedFetch, "title");
    const result = await service.unsubscribe("a@x.com", "https://push/ok");

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      { where: { endpoint: "https://push/ok", memberId: "a@x.com" } },
    ]);
  });

  it("returns reason:unavailable when the pushSubscription model is absent", async () => {
    const prisma = {
      chatThreadWatch: { findMany: async () => [] },
    };
    const service = makeService(prisma as never, vapid, unusedFetch, "title");
    const result = await service.unsubscribe("a@x.com", "https://push/ok");
    expect(result).toEqual({ ok: false, reason: "unavailable" });
  });

  it("swallows a deleteMany failure and still returns ok:true", async () => {
    const prisma = {
      chatThreadWatch: { findMany: async () => [] },
      pushSubscription: {
        findMany: async () => [],
        deleteMany: async () => {
          throw new Error("db down");
        },
      },
    };
    const service = makeService(prisma as never, vapid, unusedFetch, "title");
    const result = await service.unsubscribe("a@x.com", "https://push/ok");
    expect(result).toEqual({ ok: true });
  });
});
