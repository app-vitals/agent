import { afterEach, describe, expect, it } from "bun:test";
import { CODEX_MODEL_ENV_KEY, createRunCodex } from "./codex-runner.ts";
import { RuntimeUnavailableError } from "./dispatching-runner.ts";

const savedModel = process.env[CODEX_MODEL_ENV_KEY];
afterEach(() => {
  if (savedModel === undefined) delete process.env[CODEX_MODEL_ENV_KEY];
  else process.env[CODEX_MODEL_ENV_KEY] = savedModel;
});

const enc = new TextEncoder();
const turnLines = [
  JSON.stringify({ type: "thread.started", thread_id: "t-new" }),
  JSON.stringify({
    type: "item.completed",
    item: { id: "i0", type: "agent_message", text: "ok" },
  }),
  JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 1, output_tokens: 1 },
  }),
];

/** A spawner that records each argv and answers with one `--json` turn. */
function recordingSpawner(argvs: string[][]) {
  return ((cmd: string[]) => {
    argvs.push([...cmd]);
    const empty = () =>
      new ReadableStream<Uint8Array>({ start: (c) => c.close() });
    return {
      stdin: { write: () => 0, end: () => {} },
      stdout: new ReadableStream<Uint8Array>({
        start(c) {
          for (const l of turnLines) c.enqueue(enc.encode(`${l}\n`));
          c.close();
        },
      }),
      stderr: empty(),
      exited: Promise.resolve(0),
      kill: () => {},
    };
  }) as unknown as typeof Bun.spawn;
}

function memoryStore(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    get: (k: string) => map.get(k),
    set: (k: string, id: string) => void map.set(k, id),
  };
}

function build(argvs: string[][], sessions = memoryStore()) {
  return createRunCodex({
    spawner: recordingSpawner(argvs),
    sessions,
    workspace: process.cwd(),
    timeoutMs: 5000,
    idleTimeoutMs: 5000,
    hasBinary: () => true,
  });
}

describe("createRunCodex", () => {
  it("rejects with RuntimeUnavailableError when the CLI is missing, without spawning", async () => {
    let spawned = 0;
    const run = createRunCodex({
      spawner: (() => {
        spawned++;
        throw new Error("should not spawn");
      }) as unknown as typeof Bun.spawn,
      sessions: { get: () => undefined, set: () => {} },
      workspace: process.cwd(),
      timeoutMs: 1000,
      idleTimeoutMs: 1000,
      hasBinary: () => false,
    });
    const err = await run("hi").catch((e) => e);
    expect(err).toBeInstanceOf(RuntimeUnavailableError);
    expect((err as RuntimeUnavailableError).runtime).toBe("codex");
    expect(spawned).toBe(0);
  });

  it("passes the live CODEX_MODEL as -m and records usage under it", async () => {
    process.env[CODEX_MODEL_ENV_KEY] = "model-a";
    const argvs: string[][] = [];
    const run = build(argvs);
    const out = await run("hi");
    process.env[CODEX_MODEL_ENV_KEY] = "model-b";
    await run("again");
    expect(argvs[0]?.slice(0, 2)).toEqual(["codex", "exec"]);
    const model = (argv: string[] | undefined) =>
      argv?.[(argv?.indexOf("-m") ?? -2) + 1];
    expect(model(argvs[0])).toBe("model-a");
    expect(model(argvs[1])).toBe("model-b");
    expect(Object.keys(out.modelUsage ?? {})).toEqual(["model-a"]);
  });

  it("omits -m when CODEX_MODEL is unset", async () => {
    delete process.env[CODEX_MODEL_ENV_KEY];
    const argvs: string[][] = [];
    await build(argvs)("hi");
    expect(argvs[0]).not.toContain("-m");
  });

  it("resumes only its own codex-prefixed thread id, never a claude id under the same key", async () => {
    process.env[CODEX_MODEL_ENV_KEY] = "model-a";
    const sessions = memoryStore({ k: "claude-uuid", "codex:k": "t-old" });
    const argvs: string[][] = [];
    await build(argvs, sessions)("hi", "k");
    expect(argvs[0]?.slice(0, 3)).toEqual(["codex", "exec", "resume"]);
    expect(argvs[0]).toContain("t-old");
    expect(argvs[0]).not.toContain("claude-uuid");
    expect(sessions.map.get("k")).toBe("claude-uuid");
    expect(sessions.map.get("codex:k")).toBe("t-new");
  });

  it("starts a fresh thread when only a claude id exists for the key", async () => {
    const sessions = memoryStore({ k: "claude-uuid" });
    const argvs: string[][] = [];
    await build(argvs, sessions)("hi", "k");
    expect(argvs[0]).not.toContain("resume");
    expect(argvs[0]).not.toContain("claude-uuid");
    expect(sessions.map.get("k")).toBe("claude-uuid");
    expect(sessions.map.get("codex:k")).toBe("t-new");
  });
});
