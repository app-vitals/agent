/**
 * scripts/codex-smoke.unit.test.ts
 *
 * Scrubber and missing-key behavior of scripts/codex-smoke.ts. Never invokes
 * the real Codex CLI.
 */
import { describe, expect, test } from "bun:test";
import { main, scrub, threadIdOf, USAGE } from "./codex-smoke.ts";

describe("scrub", () => {
  test("removes the exact API key", () => {
    const out = scrub('{"k":"abc123secretvalue"}', {
      secrets: ["abc123secretvalue"],
    });
    expect(out).not.toContain("abc123secretvalue");
    expect(out).toContain("[REDACTED]");
  });

  test("removes sk- keys, bearer tokens and JWTs", () => {
    const out = scrub(
      "sk-proj-ABCDEFGH12345 Bearer tok_ABCDEFGHIJ eyJhbGciOiJIUzI1.eyJzdWIiOiIx.sig_nature",
    );
    expect(out).not.toContain("sk-proj");
    expect(out).not.toContain("tok_ABCDEFGHIJ");
    expect(out).not.toContain("eyJhbGci");
  });

  test("replaces configured and generic home paths with ~", () => {
    const out = scrub(
      '{"cwd":"/work/me/proj","a":"/home/alice/x","b":"/Users/bob/y"}',
      { homes: ["/work/me"] },
    );
    expect(out).not.toContain("/work/me");
    expect(out).not.toContain("alice");
    expect(out).not.toContain("bob");
    expect(out).toContain("~/proj");
  });

  test("leaves ordinary text untouched", () => {
    expect(scrub('{"text":"hello"}')).toBe('{"text":"hello"}');
  });
});

describe("threadIdOf", () => {
  test("finds the thread id and tolerates junk lines", () => {
    const jsonl = 'not json\n{"type":"thread.started","thread_id":"t-1"}\n';
    expect(threadIdOf(jsonl)).toBe("t-1");
    expect(threadIdOf("")).toBeUndefined();
  });
});

describe("missing key", () => {
  test("main prints usage, returns 0 and writes nothing", async () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m: string) => logs.push(m);
    try {
      expect(await main({}, "/nonexistent/should-not-be-created")).toBe(0);
    } finally {
      console.log = orig;
    }
    expect(logs.join("\n")).toBe(USAGE);
    expect(USAGE).toContain("CODEX_API_KEY");
  });

  test("script exits 0 with usage when run without the key", () => {
    const p = Bun.spawnSync(["bun", `${import.meta.dir}/codex-smoke.ts`], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    });
    expect(p.exitCode).toBe(0);
    expect(p.stdout.toString()).toContain("CODEX_API_KEY");
  });
});
