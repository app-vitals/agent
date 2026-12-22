/**
 * scripts/codex-smoke.unit.test.ts
 *
 * Scrubber, missing-key and keyed-run behavior of scripts/codex-smoke.ts.
 * Never invokes the real Codex CLI: keyed runs use a fake `codex` on PATH.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  countDispatchItems,
  main,
  SCENARIOS,
  scrub,
  threadIdOf,
  USAGE,
  writeToySkills,
} from "./codex-smoke.ts";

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

describe("writeToySkills", () => {
  test("writes the parent and the toy:child skill", () => {
    const d = mkdtempSync(join(tmpdir(), "codex-toy-"));
    try {
      writeToySkills(d);
      const parent = readFileSync(join(d, "skills/toy/SKILL.md"), "utf8");
      const child = readFileSync(join(d, "skills/toy-child/SKILL.md"), "utf8");
      expect(parent).toContain("$toy:child");
      expect(parent).toContain("wait_agent");
      expect(child).toContain("name: toy:child");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("countDispatchItems", () => {
  const line = (type: string, item: Record<string, unknown>) =>
    JSON.stringify({ type, item });

  test("counts completed spawn and wait items in both shapes", () => {
    const jsonl = [
      line("item.started", { type: "collab_tool_call", tool: "spawn_agent" }),
      line("item.completed", { type: "collab_tool_call", tool: "spawn_agent" }),
      line("item.completed", { type: "mcp_tool_call", tool: "spawn_agent" }),
      line("item.completed", {
        type: "collab_tool_call",
        tool: "spawn_agent",
        status: "failed",
      }),
      line("item.completed", { type: "mcp_tool_call", tool: "wait_agent" }),
      line("item.completed", { type: "collab_tool_call", tool: "wait" }),
      line("item.completed", { type: "command_execution", tool: "wait" }),
      "junk",
    ].join("\n");
    expect(countDispatchItems(jsonl)).toEqual({ spawnItems: 2, waitItems: 2 });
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

// A fake `codex` that echoes the key and $HOME into its JSON stream. Mode is
// picked by FAKE_CODEX_MODE: "ok" (invalid model fails, others succeed),
// "no-spawn" (like "ok" but the dispatch run emits no spawn/wait items),
// "all-fail" (every run exits 1), "all-ok" (even the invalid model succeeds),
// "no-thread" (like "ok" but never prints a thread.started event).
const FAKE_CODEX = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 9.9.9 $HOME"; exit 0; fi
input=$(cat)
mode="\${FAKE_CODEX_MODE:-ok}"
if [ "$2" = "resume" ]; then echo "$@" > "$HOME/resume-args"; fi
case " $* " in *" not-a-real-model "*) bad=1;; *) bad=0;; esac
if [ "$mode" = "all-fail" ] || { [ "$mode" != "all-ok" ] && [ "$bad" = 1 ]; }; then
  echo "error: key $CODEX_API_KEY rejected for $HOME" >&2
  echo '{"type":"error","message":"boom"}'
  exit 1
fi
if [ "$mode" != "no-thread" ]; then
  echo '{"type":"thread.started","thread_id":"thread-'"$$"'"}'
fi
case "$input" in *'$toy:child'*)
  echo "$CODEX_HOME" > "$HOME/codex-home-seen"
  ls "$CODEX_HOME/skills" > "$HOME/skills-seen"
  if [ "$mode" != "no-spawn" ]; then
    echo '{"type":"item.completed","item":{"id":"i1","type":"collab_tool_call","tool":"spawn_agent","status":"completed"}}'
    echo '{"type":"item.completed","item":{"id":"i2","type":"mcp_tool_call","server":"multi_agent_v1","tool":"spawn_agent","status":"completed"}}'
    echo '{"type":"item.completed","item":{"id":"i3","type":"collab_tool_call","tool":"wait","status":"completed"}}'
  fi
  echo '{"type":"item.completed","text":"codex_home='"$CODEX_HOME"'"}';;
esac
echo '{"type":"item.completed","text":"key='"$CODEX_API_KEY"' home='"$HOME"'/proj"}'
`;

describe("main with a key", () => {
  let dir: string;
  let home: string;
  let out: string;
  let env: Record<string, string>;
  let errors: string[];
  const origLog = console.log;
  const origErr = console.error;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codex-smoke-"));
    home = join(dir, "home");
    out = join(dir, "out");
    const bin = join(dir, "bin");
    mkdirSync(home);
    mkdirSync(bin);
    writeFileSync(join(bin, "codex"), FAKE_CODEX);
    chmodSync(join(bin, "codex"), 0o755);
    env = {
      CODEX_API_KEY: "k-secret",
      HOME: home,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    };
    errors = [];
    console.log = () => {};
    console.error = (m: string) => errors.push(m);
  });

  afterEach(() => {
    console.log = origLog;
    console.error = origErr;
    rmSync(dir, { recursive: true, force: true });
  });

  test("records scrubbed fixtures, resumes the text-turn thread and writes the manifest", async () => {
    expect(await main(env, out)).toBe(0);

    const textTurn = readFileSync(join(out, "text-turn.jsonl"), "utf8");
    const tid = threadIdOf(textTurn);
    expect(tid).toBeDefined();
    expect(readFileSync(join(home, "resume-args"), "utf8")).toContain(
      tid as string,
    );

    const jsonl = readdirSync(out).filter((f) => f.endsWith(".jsonl"));
    expect(jsonl.length).toBeGreaterThan(0);
    for (const f of [...jsonl, "manifest.json"]) {
      const text = readFileSync(join(out, f), "utf8");
      expect(text).not.toContain("k-secret");
      expect(text).not.toContain(home);
    }

    const manifest = JSON.parse(
      readFileSync(join(out, "manifest.json"), "utf8"),
    );
    expect(manifest.scenarios).toEqual(SCENARIOS.map((s) => s.name));
    expect(manifest.cliVersion).toContain("codex-cli 9.9.9");
    expect(manifest.dispatch).toEqual({
      cliVersion: manifest.cliVersion,
      spawnItems: 2,
      waitItems: 1,
    });
  });

  test("dispatch runs in an isolated CODEX_HOME with the toy skills, scrubbed and cleaned up", async () => {
    expect(await main(env, out)).toBe(0);
    const codexHome = readFileSync(
      join(home, "codex-home-seen"),
      "utf8",
    ).trim();
    expect(codexHome).not.toBe("");
    expect(codexHome.startsWith(home)).toBe(false);
    expect(readFileSync(join(home, "skills-seen"), "utf8")).toContain("toy");
    expect(existsSync(codexHome)).toBe(false);
    const fixture = readFileSync(join(out, "dispatch.jsonl"), "utf8");
    expect(fixture).toContain("codex_home=~");
    expect(fixture).not.toContain(codexHome);
  });

  test("a dispatch run with no spawn or wait items returns 1 without a fixture or manifest", async () => {
    env.FAKE_CODEX_MODE = "no-spawn";
    expect(await main(env, out)).toBe(1);
    expect(existsSync(join(out, "invalid-model.jsonl"))).toBe(true);
    expect(existsSync(join(out, "dispatch.jsonl"))).toBe(false);
    expect(existsSync(join(out, "manifest.json"))).toBe(false);
    expect(errors.join("\n")).toContain(
      "fail dispatch: saw 0 spawn and 0 wait",
    );
  });

  test("a failed run returns 1, logs scrubbed stderr and records nothing", async () => {
    env.FAKE_CODEX_MODE = "all-fail";
    expect(await main(env, out)).toBe(1);
    expect(existsSync(join(out, "text-turn.jsonl"))).toBe(false);
    expect(existsSync(join(out, "manifest.json"))).toBe(false);
    const logged = errors.join("\n");
    expect(logged).toContain("fail text-turn");
    expect(logged).toContain("rejected");
    expect(logged).not.toContain("k-secret");
  });

  test("an expected failure that succeeds returns 1 without a fixture or manifest", async () => {
    env.FAKE_CODEX_MODE = "all-ok";
    expect(await main(env, out)).toBe(1);
    expect(existsSync(join(out, "text-turn.jsonl"))).toBe(true);
    expect(existsSync(join(out, "invalid-model.jsonl"))).toBe(false);
    expect(existsSync(join(out, "manifest.json"))).toBe(false);
    expect(errors.join("\n")).toContain("fail invalid-model");
  });

  test("a resume with no thread id from text-turn returns 1 without a resume fixture or manifest", async () => {
    env.FAKE_CODEX_MODE = "no-thread";
    expect(await main(env, out)).toBe(1);
    expect(existsSync(join(out, "text-turn.jsonl"))).toBe(true);
    expect(existsSync(join(out, "resume.jsonl"))).toBe(false);
    expect(existsSync(join(out, "manifest.json"))).toBe(false);
    expect(existsSync(join(home, "resume-args"))).toBe(false);
    expect(errors.join("\n")).toContain(
      "fail resume: no thread id from text-turn",
    );
  });
});
