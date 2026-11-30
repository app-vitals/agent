import { describe, expect, it } from "bun:test";
import { deleteMemberRows, stampMemberId } from "./member-id-stamp.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";

const TABLES = [
  "agentMember",
  "chatThreadWatch",
  "pushSubscription",
  "userNotificationPrefs",
] as const;

type Call = { table: string; op: string; args: any };

function fakeClient(counts: Partial<Record<(typeof TABLES)[number], number>> = {}) {
  const calls: Call[] = [];
  const client: any = {};
  for (const t of TABLES) {
    client[t] = {
      updateMany: async (args: any) => {
        calls.push({ table: t, op: "updateMany", args });
        return { count: counts[t] ?? 0 };
      },
      deleteMany: async (args: any) => {
        calls.push({ table: t, op: "deleteMany", args });
        return { count: counts[t] ?? 0 };
      },
    };
  }
  return { client: client as PrismaTransactionClient, calls };
}

describe("stampMemberId", () => {
  it("stamps null-memberId rows in all four tables with a normalized, case-insensitive email", async () => {
    const { client, calls } = fakeClient();
    await stampMemberId(client, "  Bob@X.com ", "m1");
    expect(calls.map((c) => c.table).sort()).toEqual([...TABLES].sort());
    const email = { equals: "bob@x.com", mode: "insensitive" };
    for (const c of calls) {
      expect(c.op).toBe("updateMany");
      expect(c.args.data).toEqual({ memberId: "m1" });
      expect(c.args.where.memberId).toBeNull();
      const field = c.table === "agentMember" ? "email" : "userEmail";
      expect(c.args.where[field]).toEqual(email);
    }
  });

  it("returns the summed count of changed rows", async () => {
    const { client } = fakeClient({ agentMember: 2, pushSubscription: 3 });
    expect(await stampMemberId(client, "a@b.c", "m1")).toBe(5);
  });

  it("returns 0 when nothing matches", async () => {
    const { client } = fakeClient();
    expect(await stampMemberId(client, "a@b.c", "m1")).toBe(0);
  });
});

describe("deleteMemberRows", () => {
  it("matches rows by memberId or by email with null memberId, leaving other members' rows", async () => {
    const { client, calls } = fakeClient();
    await deleteMemberRows(client, "Bob@X.com", "m1");
    expect(calls.map((c) => c.table).sort()).toEqual([...TABLES].sort());
    const email = { equals: "bob@x.com", mode: "insensitive" };
    for (const c of calls) {
      expect(c.op).toBe("deleteMany");
      const field = c.table === "agentMember" ? "email" : "userEmail";
      expect(c.args.where).toEqual({
        OR: [{ memberId: "m1" }, { [field]: email, memberId: null }],
      });
    }
  });

  it("returns the summed count of deleted rows", async () => {
    const { client } = fakeClient({
      agentMember: 1,
      chatThreadWatch: 1,
      userNotificationPrefs: 4,
    });
    expect(await deleteMemberRows(client, "a@b.c", "m1")).toBe(6);
  });
});
