/**
 * scripts/codex-smoke.ts
 *
 * Authenticated smoke run of the Codex adapter against the real `codex` CLI.
 * Runs five scenarios (text turn, shell-command turn, resume, forced failure,
 * subagent dispatch) and records each raw `--json` JSONL stream, scrubbed of secrets and machine
 * paths, under runtime/fixtures/codex-json/real/ with a manifest.
 *
 * Usage: CODEX_API_KEY=... bun scripts/codex-smoke.ts
 *
 * Without CODEX_API_KEY it prints usage and exits 0, so it is safe in CI.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { codexAdapter } from "../runtime/codex.ts";

export const USAGE: string = `codex-smoke: records real Codex CLI JSONL fixtures.

CODEX_API_KEY is not set, so nothing was run.

To record fixtures:
  CODEX_API_KEY=<key> bun scripts/codex-smoke.ts

Output: runtime/fixtures/codex-json/real/<scenario>.jsonl and manifest.json`;

export const OUT_DIR: string = resolve(
  import.meta.dir,
  "../runtime/fixtures/codex-json/real",
);

const REDACTED = "[REDACTED]";

export interface ScrubOptions {
  /** Exact secret values to remove (e.g. the API key in use). */
  secrets?: readonly string[];
  /** Home directories to replace with `~`. */
  homes?: readonly string[];
}

/** Remove keys, tokens and home paths from raw text. */
export function scrub(text: string, opts: ScrubOptions = {}): string {
  let out = text;
  for (const secret of opts.secrets ?? []) {
    if (secret) out = out.split(secret).join(REDACTED);
  }
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, `Bearer ${REDACTED}`)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED)
    .replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
      REDACTED,
    );
  for (const home of opts.homes ?? []) {
    if (home && home !== "/") out = out.split(home).join("~");
  }
  // Any other user's home directory.
  return out
    .replace(/\/home\/[^/\s"'\\]+/g, "~")
    .replace(/\/Users\/[^/\s"'\\]+/g, "~");
}

interface Scenario {
  name: string;
  prompt: string;
  model: string;
  /** Resume the thread recorded by this earlier scenario. */
  resumeFrom?: string;
  /** The CLI is expected to exit non-zero for this scenario. */
  expectFailure?: boolean;
  /** Run in an isolated CODEX_HOME holding the toy skills; assert spawn + wait items. */
  dispatch?: boolean;
}

export const CHILD_TOKEN_A: string = "toy-token-alpha";
export const CHILD_TOKEN_B: string = "toy-token-beta";

/**
 * Write the toy skills under `<codexHome>/skills`: `toy` (the parent, which
 * spawns two `$toy:child` subagents, waits for both and reports their tokens)
 * and `toy-child` (named `toy:child`, replies with the token it was given).
 */
export function writeToySkills(codexHome: string): void {
  const parent = join(codexHome, "skills", "toy");
  const child = join(codexHome, "skills", "toy-child");
  mkdirSync(parent, { recursive: true });
  mkdirSync(child, { recursive: true });
  writeFileSync(
    join(parent, "SKILL.md"),
    `---
name: toy
description: Spawn two toy:child subagents, wait for both and report their tokens.
---

Spawn exactly two subagents with spawn_agent. Tell the first to use $toy:child
with the token ${CHILD_TOKEN_A}, and the second to use $toy:child with the token
${CHILD_TOKEN_B}. Then call wait_agent until both have finished, and reply with
both tokens they returned.
`,
  );
  writeFileSync(
    join(child, "SKILL.md"),
    `---
name: toy:child
description: Reply with the single token you were given and nothing else.
---

Reply with only the token given in your instructions.
`,
  );
}

interface DispatchCounts {
  spawnItems: number;
  waitItems: number;
}

/**
 * Count completed subagent items in a JSONL stream. Both shapes are handled:
 * `collab_tool_call` and `mcp_tool_call` items whose tool is `spawn_agent`,
 * or `wait` / `wait_agent`. Failed spawns are not counted.
 */
export function countDispatchItems(jsonl: string): DispatchCounts {
  const counts: DispatchCounts = { spawnItems: 0, waitItems: 0 };
  for (const line of jsonl.split("\n")) {
    let ev: {
      type?: string;
      item?: { type?: string; tool?: string; status?: string };
    };
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const item = ev?.item;
    if (ev?.type !== "item.completed" || !item) continue;
    if (item.type !== "collab_tool_call" && item.type !== "mcp_tool_call") {
      continue;
    }
    if (item.tool === "spawn_agent" && item.status !== "failed") {
      counts.spawnItems++;
    } else if (item.tool === "wait" || item.tool === "wait_agent") {
      counts.waitItems++;
    }
  }
  return counts;
}

export const SCENARIOS: readonly Scenario[] = [
  { name: "text-turn", prompt: "Reply with the single word: ok", model: "" },
  {
    name: "shell-command",
    prompt: "Run the shell command `echo codex-smoke` and report its output.",
    model: "",
  },
  {
    name: "resume",
    prompt: "What single word did I ask you to reply with earlier?",
    model: "",
    resumeFrom: "text-turn",
  },
  {
    name: "invalid-model",
    prompt: "Reply with the single word: ok",
    model: "not-a-real-model",
    expectFailure: true,
  },
  {
    name: "dispatch",
    prompt: `Use $toy to dispatch two $toy:child subagents (tokens ${CHILD_TOKEN_A} and ${CHILD_TOKEN_B}), wait for both with wait_agent, and report both tokens.`,
    model: "",
    dispatch: true,
  },
];

/** The first `thread.started` thread id in a JSONL stream, if any. */
export function threadIdOf(jsonl: string): string | undefined {
  for (const line of jsonl.split("\n")) {
    try {
      const ev = JSON.parse(line);
      if (ev?.type === "thread.started" && typeof ev.thread_id === "string") {
        return ev.thread_id;
      }
    } catch {
      // not JSON; skip
    }
  }
  return undefined;
}

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runScenario(
  bin: string,
  s: Scenario,
  threadId: string | undefined,
  env: Record<string, string | undefined>,
): Promise<RunResult> {
  const built = codexAdapter.buildArgs({
    message: s.prompt,
    resumeSessionId: threadId,
    model: s.model,
    allowedTools: [],
  });
  const { args, stdin } = codexAdapter.prepareSpawn?.(built) ?? {
    args: built,
    stdin: "",
  };
  const proc = Bun.spawn([bin, ...args], {
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

function cliVersion(
  bin: string,
  env: Record<string, string | undefined>,
): string {
  const p = Bun.spawnSync([bin, "--version"], { env });
  return p.stdout.toString().trim() || "unknown";
}

export async function main(
  env: Record<string, string | undefined> = process.env,
  outDir: string = OUT_DIR,
): Promise<number> {
  const key = env.CODEX_API_KEY?.trim();
  if (!key) {
    console.log(USAGE);
    return 0;
  }
  const scrubOpts: ScrubOptions = {
    secrets: [key],
    homes: [env.HOME ?? homedir(), process.cwd()],
  };
  const bin =
    Bun.which(codexAdapter.binary, { PATH: env.PATH ?? "" }) ??
    codexAdapter.binary;
  mkdirSync(outDir, { recursive: true });
  const threads = new Map<string, string>();
  const recorded: string[] = [];
  let dispatch:
    | { cliVersion: string; spawnItems: number; waitItems: number }
    | undefined;
  const version = scrub(cliVersion(bin, env), scrubOpts);
  for (const s of SCENARIOS) {
    const resumeId = s.resumeFrom ? threads.get(s.resumeFrom) : undefined;
    if (s.resumeFrom && !resumeId) {
      console.error(`fail ${s.name}: no thread id from ${s.resumeFrom}`);
      return 1;
    }
    let codexHome: string | undefined;
    let run: RunResult;
    try {
      let runEnv = env;
      if (s.dispatch) {
        codexHome = mkdtempSync(join(tmpdir(), "codex-smoke-home-"));
        writeToySkills(codexHome);
        runEnv = { ...env, CODEX_HOME: codexHome };
      }
      run = await runScenario(bin, s, resumeId, runEnv);
    } finally {
      if (codexHome) rmSync(codexHome, { recursive: true, force: true });
    }
    if (codexHome) scrubOpts.homes = [...(scrubOpts.homes ?? []), codexHome];
    const failed = run.exitCode !== 0;
    if (failed !== Boolean(s.expectFailure)) {
      // A failed run is not a fixture: an expired key would otherwise
      // overwrite a good recording with an error stream.
      const want = s.expectFailure ? "non-zero" : "0";
      console.error(
        `fail ${s.name}: exit ${run.exitCode}, expected ${want}; nothing recorded`,
      );
      const stderr = scrub(run.stderr, scrubOpts).trim();
      if (stderr) console.error(stderr);
      return 1;
    }
    const raw = run.stdout;
    if (s.dispatch) {
      const counts = countDispatchItems(raw);
      if (counts.spawnItems === 0 || counts.waitItems === 0) {
        console.error(
          `fail ${s.name}: saw ${counts.spawnItems} spawn and ${counts.waitItems} wait items; nothing recorded`,
        );
        return 1;
      }
      dispatch = { cliVersion: version, ...counts };
    }
    const tid = threadIdOf(raw);
    if (tid) threads.set(s.name, tid);
    writeFileSync(join(outDir, `${s.name}.jsonl`), scrub(raw, scrubOpts));
    recorded.push(s.name);
    console.log(`recorded ${s.name}`);
  }
  const manifest = { cliVersion: version, scenarios: recorded, dispatch };
  writeFileSync(
    join(outDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
