/**
 * Boot-wiring shape: a dispatching runner holding the real Claude and Codex
 * runners over fake spawners, flipped through the live runtime setting.
 */
import { afterEach, describe, expect, it } from "bun:test";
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

function spawner(binaries: string[], lines: string[]) {
  return ((cmd: string[]) => {
    binaries.push(cmd[0] as string);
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

function build(binaries: string[], hasBinary = () => true) {
  const sessions = { get: () => undefined, set: () => {} };
  return createDispatchingRunner({
    runners: {
      claude: createRunClaude(spawner(binaries, claudeLines), sessions),
      codex: createRunCodex({
        spawner: spawner(binaries, codexLines),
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
});
