import { afterEach, beforeEach, expect, test } from "bun:test";
import { createRunClaude } from "./claude.ts";

const KEYS = [
  "GH_APP_PRIVATE_KEY",
  "SLACK_SIGNING_SECRET",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  "OPERATOR_CUSTOM_VAR",
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.GH_APP_PRIVATE_KEY = "pem";
  process.env.SLACK_SIGNING_SECRET = "sign";
  process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "ts-token";
  process.env.OPERATOR_CUSTOM_VAR = "custom";
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

test("a real child spawned via the claude spawner lacks runtime-only secrets", async () => {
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
  expect(childEnv).not.toContain("GH_APP_PRIVATE_KEY");
  expect(childEnv).not.toContain("SLACK_SIGNING_SECRET");
  expect(childEnv).toContain("SHIPWRIGHT_TASK_STORE_TOKEN=ts-token");
  expect(childEnv).toContain("OPERATOR_CUSTOM_VAR=custom");
});
