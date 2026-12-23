/**
 * admin/src/account-move.unit.test.ts
 *
 * multi-account-2.6: mapping and receipt parsing, the CLI's argument handling
 * (every case exits before any database use), the shipped example mapping,
 * and the admin image guard that keeps the tool in the released image.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatPlan,
  MoveInputError,
  parseMapping,
  parseReceipt,
} from "./account-move.ts";
import { runMoveAccountsCli, USAGE } from "./move-accounts.ts";

const ADMIN = join(import.meta.dir, "..");
const ROOT = join(ADMIN, "..");

describe("parseMapping", () => {
  it("fills defaults and lowercases member emails", () => {
    const m = parseMapping({
      accounts: [
        { id: "example-a", members: [{ email: "Someone@Example.com" }] },
      ],
    });
    expect(m.accounts[0]).toEqual({
      id: "example-a",
      agents: [],
      members: [{ email: "someone@example.com", role: "member" }],
    });
    expect(m.settings).toEqual([]);
  });

  it.each([
    ["an unknown top-level key", { agents: [] }],
    ["an unknown account key", { accounts: [{ id: "a", owner: "x" }] }],
    ["a bad account id", { accounts: [{ id: "has space" }] }],
    ["a negative agent limit", { accounts: [{ id: "a", maxAgents: -1 }] }],
    [
      "an unknown role",
      {
        accounts: [
          { id: "a", members: [{ email: "x@example.com", role: "admin" }] },
        ],
      },
    ],
    [
      "an unknown setting",
      { settings: [{ setting: "nope", toAccountId: "a" }] },
    ],
    [
      "a specialty on a non-template setting",
      {
        settings: [
          { setting: "slackConfigToken", specialty: "x", toAccountId: "a" },
        ],
      },
    ],
    ["a non-object", "nope"],
  ])("rejects %s", (_label, raw) => {
    expect(() => parseMapping(raw)).toThrow(MoveInputError);
  });

  it("accepts the shipped example mapping", () => {
    const raw = JSON.parse(
      readFileSync(join(ADMIN, "account-move.example.json"), "utf8"),
    );
    expect(parseMapping(raw).accounts.length).toBeGreaterThan(0);
  });
});

describe("parseReceipt", () => {
  it("round-trips a receipt", () => {
    const receipt = {
      kind: "admin-account-move",
      version: 1,
      appliedAt: "2026-01-01T00:00:00.000Z",
      changes: [
        {
          type: "moveAgent",
          agentId: "a1",
          name: "example-agent",
          from: "example-b",
          to: "example-a",
        },
      ],
    };
    expect(parseReceipt(receipt)).toEqual(receipt as never);
  });

  it("rejects something that is not a receipt", () => {
    expect(() => parseReceipt({ changes: [] })).toThrow(MoveInputError);
  });
});

describe("formatPlan", () => {
  it("says when there is nothing to change", () => {
    expect(formatPlan({ changes: [], warnings: [], skipped: [] })).toContain(
      "nothing to change",
    );
  });
});

describe("move-accounts CLI argument handling", () => {
  async function cli(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const db = new Proxy(
      {},
      {
        get() {
          throw new Error("the database must not be used");
        },
      },
    );
    const code = await runMoveAccountsCli(args, {
      db: db as never,
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("prints usage with --help", async () => {
    const r = await cli(["--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe(USAGE);
  });

  it.each([
    [[]],
    [["--mapping", "a.json", "--reverse", "b.json"]],
    [["--mapping", "a.json", "--apply"]],
    [["--reverse", "b.json", "--receipt", "c.json"]],
    [["--bogus"]],
  ])("exits 2 on bad arguments %j", async (args) => {
    expect((await cli(args)).code).toBe(2);
  });

  it("refuses to overwrite an existing receipt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "account-move-unit-"));
    const receipt = join(dir, "r.json");
    writeFileSync(receipt, "{}");
    const r = await cli([
      "--mapping",
      "m.json",
      "--apply",
      "--receipt",
      receipt,
    ]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("already exists");
  });

  it("exits 2 on an unreadable or invalid mapping", async () => {
    const dir = mkdtempSync(join(tmpdir(), "account-move-unit-"));
    expect((await cli(["--mapping", join(dir, "missing.json")])).code).toBe(2);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ accounts: [{ id: "has space" }] }));
    expect((await cli(["--mapping", bad])).code).toBe(2);
  });
});

describe("account move tool in the admin image", () => {
  const dockerfile = readFileSync(join(ADMIN, "Dockerfile"), "utf8");
  const ignored = readFileSync(join(ROOT, ".dockerignore"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));

  it("copies the whole build context into the image", () => {
    expect(dockerfile).toMatch(/^COPY \. \.$/m);
  });

  it.each([
    "admin/src/move-accounts.ts",
    "admin/src/account-move.ts",
    "admin/account-move.example.json",
  ])("keeps %s in the build context", (path) => {
    for (const rule of ignored) {
      const prefix = rule.replace(/^\*\*\//, "").replace(/\/$/, "");
      const parts = path.split("/");
      // .dockerignore here holds only plain names and **/name rules.
      expect(
        parts.some(
          (p, i) => parts.slice(0, i + 1).join("/") === prefix || p === prefix,
        ),
      ).toBe(false);
    }
  });

  it("runs the tool's --help during the build, after prisma generate", () => {
    const generate = dockerfile.indexOf("prisma generate");
    const guard = dockerfile.indexOf(
      "RUN bun admin/src/move-accounts.ts --help",
    );
    expect(generate).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(generate);
    expect(guard).toBeLessThan(dockerfile.indexOf("USER 1000"));
  });
});
