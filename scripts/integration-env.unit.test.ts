import { describe, expect, test } from "bun:test";
import {
  buildRunPlan,
  deriveDatabaseNames,
  quoteIdent,
  redact,
  urlForDatabase,
} from "./integration-env";

const URL_IN =
  "postgres://u%40x:p%2Fw@db.example:5433/scratch?sslmode=require&x=1";

describe("deriveDatabaseNames", () => {
  test("derives distinct admin and chat names with the base and suffix", () => {
    const n = deriveDatabaseNames("scratch", "abc123");
    expect(n.admin).toBe("scratch_admin_abc123");
    expect(n.chat).toBe("scratch_chat_abc123");
  });

  test("distinct inputs give distinct names; same base with distinct suffix too", () => {
    const a = deriveDatabaseNames("one", "s1");
    const b = deriveDatabaseNames("two", "s1");
    const c = deriveDatabaseNames("one", "s2");
    const all = [a.admin, a.chat, b.admin, b.chat, c.admin, c.chat];
    expect(new Set(all).size).toBe(all.length);
  });

  test("names stay within 63 chars and keep the suffix when base is long", () => {
    const n = deriveDatabaseNames("x".repeat(200), "deadbeef01");
    for (const name of [n.admin, n.chat]) {
      expect(name.length).toBeLessThanOrEqual(63);
      expect(name.endsWith("_deadbeef01")).toBe(true);
    }
    expect(n.admin).not.toBe(n.chat);
  });

  test("sanitizes to a valid lowercase identifier", () => {
    const n = deriveDatabaseNames('we"ird; DROP-db', "a1");
    expect(n.admin).toMatch(/^[a-z_][a-z0-9_]*$/);
    expect(n.chat).toMatch(/^[a-z_][a-z0-9_]*$/);
  });

  test("empty or digit-leading base still yields a valid identifier", () => {
    expect(deriveDatabaseNames("", "a1").admin).toMatch(/^[a-z_][a-z0-9_]*$/);
    expect(deriveDatabaseNames("9db", "a1").admin).toMatch(
      /^[a-z_][a-z0-9_]*$/,
    );
  });
});

describe("urlForDatabase", () => {
  test("replaces only the database, preserving credentials, host, port, query", () => {
    const out = new URL(urlForDatabase(URL_IN, "other_db"));
    expect(out.pathname).toBe("/other_db");
    expect(out.username).toBe("u%40x");
    expect(out.password).toBe("p%2Fw");
    expect(out.hostname).toBe("db.example");
    expect(out.port).toBe("5433");
    expect(out.searchParams.get("sslmode")).toBe("require");
    expect(out.searchParams.get("x")).toBe("1");
  });
});

describe("quoteIdent", () => {
  test("wraps in double quotes and doubles embedded quotes", () => {
    expect(quoteIdent("abc")).toBe('"abc"');
    expect(quoteIdent('a"b')).toBe('"a""b"');
  });
});

describe("redact", () => {
  test("removes every secret URL and its password from text", () => {
    const text = `failed connecting to ${URL_IN} with p%2Fw`;
    const out = redact(text, [URL_IN]);
    expect(out).not.toContain("db.example");
    expect(out).not.toContain("p%2Fw");
  });

  test("scrubs any postgres:// URL even if not listed", () => {
    expect(redact("x postgres://a:b@h/d y", [])).not.toContain("a:b@");
  });
});

describe("buildRunPlan", () => {
  const urls = {
    admin: "postgres://u:p@h:5432/run_admin_x",
    chat: "postgres://u:p@h:5432/run_chat_x",
  };

  test("points the admin vars at the admin DB and the chat var at the chat DB", () => {
    const { env } = buildRunPlan("/repo/", urls, []);
    expect(env).toEqual({
      DATABASE_URL_ADMIN_TEST: urls.admin,
      DATABASE_URL_SHIPWRIGHT_ADMIN: urls.admin,
      DATABASE_URL_SHIPWRIGHT_CHAT: urls.chat,
    });
  });

  test("migrates admin then chat, each from its own package dir", () => {
    const { migrations } = buildRunPlan("/repo/", urls, []);
    expect(migrations).toEqual([
      {
        cmd: ["bunx", "prisma", "migrate", "deploy", "--schema=prisma/schema"],
        cwd: "/repo/admin",
      },
      { cmd: ["bunx", "prisma", "migrate", "deploy"], cwd: "/repo/chat" },
    ]);
  });

  test("runs test:integration from the root with the caller's args", () => {
    const { test: run } = buildRunPlan("/repo", urls, [
      "a.integration.test.ts",
    ]);
    expect(run).toEqual({
      cmd: ["bun", "run", "test:integration", "a.integration.test.ts"],
      cwd: "/repo",
    });
  });

  test("passes extra test args (coverage flags) through in order", () => {
    const args = [
      "--coverage",
      "--coverage-reporter=lcov",
      "--coverage-dir=coverage/integration",
    ];
    const { test: run } = buildRunPlan("/repo", urls, args);
    expect(run.cmd).toEqual(["bun", "run", "test:integration", ...args]);
  });
});
