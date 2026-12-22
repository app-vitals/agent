/**
 * Boot-wiring shape: a dispatching runner holding the real Claude and Codex
 * runners over fake spawners, flipped through the live runtime setting.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { RunSessionStore } from "./agent-run/supervisor.ts";
import { createRunClaude } from "./claude.ts";
import { createRunCodex } from "./codex-runner.ts";
import {
  createDispatchingRunner,
  RUNTIME_ENV_KEY,
} from "./dispatching-runner.ts";

function proc(lines: string[]) {
  const enc = new TextEncoder();
  const empty = () =>
    new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  return {
    stdin: { write: () => 0, end: () => {} },
    stdout: new ReadableStream<Uint8Array>({
      start(c) {
        for (const l of lines) c.enqueue(enc.encode(`${l}\n`));
        c.close();
      },
    }),
    stderr: empty(),
    exited: Promise.resolve(0),
    kill: () => {},
  };
}

function spawner(binaries: string[], lines: string[], argvs?: string[][]) {
  return ((cmd: string[]) => {
    binaries.push(cmd[0] as string);
    argvs?.push([...cmd]);
    return proc(lines);
  }) as unknown as typeof Bun.spawn;
}

const claudeLines = [
  JSON.stringify({ type: "system", subtype: "init", session_id: "c-1" }),
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "from claude",
    session_id: "c-1",
    usage: { input_tokens: 1, output_tokens: 1 },
  }),
];
const codexLines = [
  JSON.stringify({ type: "thread.started", thread_id: "t-1" }),
  JSON.stringify({
    type: "item.completed",
    item: { id: "i0", type: "agent_message", text: "from codex" },
  }),
  JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 1, output_tokens: 1 },
  }),
];

const saved = process.env[RUNTIME_ENV_KEY];
afterEach(() => {
  if (saved === undefined) delete process.env[RUNTIME_ENV_KEY];
  else process.env[RUNTIME_ENV_KEY] = saved;
});

function build(
  binaries: string[],
  hasBinary = () => true,
  sessions: RunSessionStore = { get: () => undefined, set: () => {} },
  argvs?: string[][],
) {
  return createDispatchingRunner({
    runners: {
      claude: createRunClaude(spawner(binaries, claudeLines, argvs), sessions),
      codex: createRunCodex({
        spawner: spawner(binaries, codexLines, argvs),
        sessions,
        workspace: process.cwd(),
        timeoutMs: 5000,
        idleTimeoutMs: 5000,
        hasBinary,
      }),
    },
  });
}

describe("codex runner registered beside claude", () => {
  it("runs claude when unset or claude, codex when codex, flipping live", async () => {
    const binaries: string[] = [];
    const run = build(binaries);
    delete process.env[RUNTIME_ENV_KEY];
    await run("a");
    process.env[RUNTIME_ENV_KEY] = "codex";
    const out = await run("b");
    process.env[RUNTIME_ENV_KEY] = "claude";
    await run("c");
    expect(binaries).toEqual(["claude", "codex", "claude"]);
    expect(out.result).toBe("from codex");
  });

  it("fails with RuntimeUnavailableError only when the codex CLI is missing", async () => {
    const binaries: string[] = [];
    const run = build(binaries, () => false);
    process.env[RUNTIME_ENV_KEY] = "codex";
    await expect(run("x")).rejects.toThrow(/no codex adapter is available/);
    expect(binaries).toEqual([]);
    delete process.env[RUNTIME_ENV_KEY];
    await run("y");
    expect(binaries).toEqual(["claude"]);
  });

  it("keeps each runtime's session id apart when the setting flips on one shared store", async () => {
    const map = new Map<string, string>();
    const sessions: RunSessionStore = {
      get: (k) => map.get(k),
      set: (k, id) => void map.set(k, id),
    };
    const binaries: string[] = [];
    const argvs: string[][] = [];
    const run = build(binaries, () => true, sessions, argvs);
    delete process.env[RUNTIME_ENV_KEY];
    await run("a", "thread-1");
    process.env[RUNTIME_ENV_KEY] = "codex";
    await run("b", "thread-1");
    await run("c", "thread-1");
    process.env[RUNTIME_ENV_KEY] = "claude";
    await run("d", "thread-1");
    expect(binaries).toEqual(["claude", "codex", "codex", "claude"]);
    // First codex turn: fresh thread, never handed the claude id.
    expect(argvs[1]).not.toContain("resume");
    expect(argvs[1]).not.toContain("c-1");
    // Second codex turn resumes its own thread.
    expect(argvs[2]?.slice(0, 3)).toEqual(["codex", "exec", "resume"]);
    expect(argvs[2]).toContain("t-1");
    // Back on claude: resumes the claude session, not the codex thread.
    expect(argvs[3]).toContain("c-1");
    expect(argvs[3]).not.toContain("t-1");
    expect(Object.fromEntries(map)).toEqual({
      "thread-1": "c-1",
      "codex:thread-1": "t-1",
    });
  });
});
