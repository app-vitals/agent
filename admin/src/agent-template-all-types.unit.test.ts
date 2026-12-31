/**
 * admin/src/agent-template-all-types.unit.test.ts
 * The boot gate around the all-types template conversion: retries, and the
 * error that stops the boot. The conversion itself is covered against
 * Postgres in agent-template-all-types.integration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { requireAllTypesConverted } from "./agent-template-all-types.ts";

const SOURCE = { id: "tpl-1", accountId: "acct-1" };
const SECRET = "made-up-stored-value";

/** `failures` conversions fail first; `listFailures` listings before those. */
function setup(failures: number, listFailures = 0) {
  let pending = true;
  let attempts = 0;
  let lists = 0;
  const waits: number[] = [];
  const lines: string[] = [];
  const push = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  const fail = () =>
    Promise.reject(
      Object.assign(new Error(SECRET), { name: "DbError", code: "P2028" }),
    );
  const prisma = {
    agentTemplate: {
      findMany: () =>
        lists++ < listFailures
          ? fail()
          : Promise.resolve(pending ? [SOURCE] : []),
    },
    $transaction: () => {
      if (attempts++ < failures) return fail();
      pending = false;
      return Promise.resolve(null);
    },
  } as unknown as PrismaClient;
  const run = () =>
    requireAllTypesConverted({
      prisma,
      registry: {},
      recorder: { record: async () => {} },
      logger: { log: push, error: push },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
  return { run, waits, lines, count: () => ({ attempts, lists }) };
}

const messageOf = (p: Promise<void>) =>
  p.then(
    () => "",
    (err: Error) => err.message,
  );

describe("requireAllTypesConverted", () => {
  it("resolves at once with nothing to convert, without waiting", async () => {
    const t = setup(0);
    await t.run();
    await t.run();
    expect(t.count()).toEqual({ attempts: 1, lists: 2 });
    expect(t.waits).toEqual([]);
  });

  it("retries a failure that passes", async () => {
    const t = setup(2);
    await t.run();
    expect(t.count().attempts).toBe(3);
    expect(t.waits).toHaveLength(2);
  });

  it("gives up with the account, template, reason and docs, never a stored value", async () => {
    const t = setup(Number.POSITIVE_INFINITY);
    const message = await messageOf(t.run());
    expect(message).toContain("account=acct-1 template=tpl-1");
    expect(message).toContain("DbError (P2028)");
    expect(message).toContain("docs/upgrade-secrets-and-connections.md");
    expect(message).toContain("previous version");
    expect(message + t.lines.join("\n")).not.toContain(SECRET);
    expect(t.count().attempts).toBe(t.waits.length + 1);
  });

  it("also gives up when the templates cannot be listed", async () => {
    const message = await messageOf(setup(0, Number.POSITIVE_INFINITY).run());
    expect(message).toContain("could not list all-types templates");
    expect(message).toContain("DbError (P2028)");
    expect(message).not.toContain(SECRET);
    await setup(0, 1).run();
  });
});
