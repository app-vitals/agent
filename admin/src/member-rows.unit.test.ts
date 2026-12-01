import { describe, expect, it } from "bun:test";
import { deleteMemberRows } from "./member-rows.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";

const TABLES = [
  "agentMember",
  "chatThreadWatch",
  "pushSubscription",
  "userNotificationPrefs",
] as const;

type Call = { table: string; where: unknown };

function fakeClient(
  counts: Partial<Record<(typeof TABLES)[number], number>> = {},
) {
  const calls: Call[] = [];
  const client = Object.fromEntries(
    TABLES.map((table) => [
      table,
      {
        deleteMany: async ({ where }: { where: unknown }) => {
          calls.push({ table, where });
          return { count: counts[table] ?? 0 };
        },
      },
    ]),
  );
  return { client: client as unknown as PrismaTransactionClient, calls };
}

describe("deleteMemberRows", () => {
  it("deletes only the member's rows, by memberId, in all four tables", async () => {
    const { client, calls } = fakeClient();
    await deleteMemberRows(client, "m1");
    expect(calls.map((c) => c.table).sort()).toEqual([...TABLES].sort());
    for (const c of calls) expect(c.where).toEqual({ memberId: "m1" });
  });

  it("returns the summed count of deleted rows", async () => {
    const { client } = fakeClient({
      agentMember: 1,
      chatThreadWatch: 1,
      userNotificationPrefs: 4,
    });
    expect(await deleteMemberRows(client, "m1")).toBe(6);
  });
});
