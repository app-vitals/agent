import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunClaude } from "./claude.ts";
import { handleCronRequest } from "./cron-handler.ts";

const STRIPPED = [
  "GH_APP_PRIVATE_KEY",
  "SLACK_SIGNING_SECRET",
  "SENTRY_DSN",
  "GROQ_API_KEY",
  "ELEVENLABS_API_KEY",
] as const;
const KEPT = {
  SHIPWRIGHT_TASK_STORE_TOKEN: "ts-token",
  SLACK_BOT_TOKEN: "xoxb-bot",
  GH_TOKEN: "gh-pat",
  OPERATOR_CUSTOM_VAR: "custom",
} as const;
const KEYS = [...STRIPPED, ...Object.keys(KEPT)];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  for (const k of STRIPPED) process.env[k] = `${k}-value`;
  Object.assign(process.env, KEPT);
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function expectChildEnv(childEnv: string) {
  for (const k of STRIPPED) expect(childEnv).not.toContain(`${k}=`);
  for (const [k, v] of Object.entries(KEPT))
    expect(childEnv).toContain(`${k}=${v}`);
}

test("a real child spawned via the claude spawner lacks runtime-only vars", async () => {
  let childEnv = "";
  // Spawner stand-in that runs a real child (`env`) with the options claude.ts built.
  const spawner = ((_cmd: string[], opts: Record<string, unknown>) => {
    const proc = Bun.spawn(["env"], {
      env: opts.env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    void new Response(proc.stdout).text().then((t) => {
      childEnv = t;
    });
    return proc;
  }) as never;
  const run = createRunClaude(spawner, new Map() as never, "m", process.cwd());
  await run("hi").catch(() => {});
  await Bun.sleep(100);
  expectChildEnv(childEnv);
});

test("a real preCheck child lacks runtime-only vars", async () => {
  const dir = mkdtempSync(join(tmpdir(), "child-env-precheck-"));
  const script = join(dir, "dump-env.ts");
  writeFileSync(
    script,
    `console.log(Object.entries(process.env).map(([k, v]) => k + "=" + v).join("\\n"));`,
  );
  let prompt = "";
  await handleCronRequest(
    { jobId: "j1", prompt: "original", silent: true, preCheck: script },
    {
      slack: undefined,
      workspace: dir,
      runner: (async (p: string) => {
        prompt = p;
        return { text: "ok" };
      }) as never,
    },
  ).catch(() => {});
  expectChildEnv(prompt);
});
