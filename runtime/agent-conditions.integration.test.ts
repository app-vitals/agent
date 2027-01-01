/**
 * Pause conditions through the real scheduling path: startAgent runs in a
 * child process against a fake admin, chat and error-tracking server, with stub
 * `claude` and `codex` CLIs whose login is rejected until it is replaced or
 * accepted. The child's clock for conditions reads an offset file, so an hour
 * passes at once. Jobs come due several times a second in place of node-cron's
 * timing; the cron sync, the gate and the runs are the real ones.
 *
 * To check that nothing was sent, a case waits until the agent has had the
 * chance to send it: later config and cron syncs, and then a tick of every
 * scheduled job (`nextTicks`) or passes of the condition-message timer
 * (`nextMessagePasses`).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { topLevelPermanent as codexLoginRejected } from "./fixtures/codex-json/errors.ts";

const AGENT_ID = "conditions-test-agent";
const TEST_TIMEOUT_MS = 90_000;
const HOUR_MS = 60 * 60_000;
/** How often the child's scheduled jobs, syncs, polls and timers come due. */
const TICK_MS = 100;

interface Job {
  id: string;
  schedule: string;
  runRequestedAt?: string;
}

interface RunRow {
  jobId: string;
  body: Record<string, unknown>;
}

let root: string;
let harness: Harness | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agent-conditions-"));
  mkdirSync(join(root, "home"));
  mkdirSync(join(root, "bin"));
});

afterEach(async () => {
  await harness?.stop();
  harness = undefined;
  rmSync(root, { recursive: true, force: true });
});

const file = (name: string) => join(root, name);
const lines = (name: string) =>
  existsSync(file(name))
    ? readFileSync(file(name), "utf8").split("\n").filter(Boolean)
    : [];

async function until(what: string, done: () => boolean, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}\n${harness?.output()}`);
    }
    await Bun.sleep(25);
  }
}

/** Each stub logs the first line of its prompt, then accepts or rejects. */
function writeStubs() {
  const claudeResult = (extra: object) =>
    JSON.stringify({ type: "result", session_id: "s-1", ...extra });
  const stubs = {
    claude: `if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
if [ "$1" != "-p" ]; then exit 0; fi
for last; do :; done
printf '%s\\n' "$last" | head -n 1 >> ${file("claude.log")}
if [ "$ANTHROPIC_API_KEY" = "good-key" ] || [ -f ${file("accept")} ]; then
  echo '${claudeResult({ result: "done", is_error: false })}'
  exit 0
fi
echo '${claudeResult({ result: "login rejected", is_error: true, api_error_status: 401 })}'
exit 1`,
    codex: `if [ "$1" = "--version" ]; then echo "codex-cli 9.9.9"; exit 0; fi
if [ "$1" != "exec" ]; then echo '{}'; exit 0; fi
head -n 1 >> ${file("codex.log")}
echo '${JSON.stringify({ type: "thread.started", thread_id: "t-1" })}'
if [ -f ${file("reject-codex")} ]; then
  echo '${codexLoginRejected}'
  exit 1
fi
echo '${JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: "done" } })}'
echo '${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })}'`,
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(root, "bin", name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(root, "bin", name), 0o755);
  }
}

/**
 * Like the repo's index.ts, with one extension that has a loop job. With
 * FAKE_SLACK set, a stub Slack client logs each message and the 30s condition
 * timers run fast.
 *
 * ticks.log records each scheduled task ("add", "stop") and each of its ticks
 * ("start", and "end" once the gate and any run it admitted are done).
 * passes.log gets a line after each pass of the condition-message timer.
 */
function writeDriver() {
  const boot = JSON.stringify(join(import.meta.dir, "boot.ts"));
  const slack = JSON.stringify(join(import.meta.dir, "slack-startup.ts"));
  const cron = JSON.stringify(Bun.resolveSync("node-cron", import.meta.dir));
  const sentry = JSON.stringify(
    Bun.resolveSync("@sentry/bun", import.meta.dir),
  );
  writeFileSync(
    file("driver.ts"),
    `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import nodeCron from ${cron};
import * as Sentry from ${sentry};
import { startAgent } from ${boot};
import { slackClientRef } from ${slack};
const fakeSlack = !!process.env.FAKE_SLACK;
if (fakeSlack) {
  slackClientRef.set({ chat: { postMessage: async (m) => {
    appendFileSync(${JSON.stringify(file("slack.log"))}, JSON.stringify(m) + "\\n");
    return {};
  } } } as never);
}
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((fn, ms, ...rest) => {
  // The condition-message timer is told apart by what its callback calls.
  const run = String(fn).includes("messages.sync")
    ? () => { fn(); appendFileSync(${JSON.stringify(file("passes.log"))}, "pass\\n"); }
    : fn;
  return realSetInterval(run, ms === 60_000 || (fakeSlack && ms === 30_000) ? ${TICK_MS} : ms, ...rest);
}) as typeof setInterval;
const tick = (line) => appendFileSync(${JSON.stringify(file("ticks.log"))}, line + "\\n");
// Metrics are otherwise held for seconds before they are sent.
realSetInterval(() => void Sentry.flush(), ${TICK_MS});
let tasks = 0;
let ticks = 0;
// Stands in for node-cron's clock: every job is due each TICK_MS, whatever its
// expression. A job still running is not started again.
nodeCron.schedule = ((_expression: string, fn: () => Promise<void>) => {
  const id = ++tasks;
  let running = false;
  tick("add " + id);
  const timer = realSetInterval(async () => {
    if (running) return;
    running = true;
    const seq = ++ticks;
    tick("start " + id + " " + seq);
    try {
      await fn();
    } finally {
      running = false;
      tick("end " + id + " " + seq);
    }
  }, ${TICK_MS});
  return {
    stop: () => {
      tick("stop " + id);
      clearInterval(timer);
    },
  };
}) as unknown as typeof nodeCron.schedule;
const offset = () => Number(readFileSync(${JSON.stringify(file("offset"))}, "utf8"));
const ok = async () => ({ verb: "fake", target: "", exitCode: 0, stdout: "" });
await startAgent([(ctx) => ({
  onConfigSync: () => {
    if (existsSync(${JSON.stringify(file("loop-condition"))})) {
      ctx.conditions?.start({ type: "source-host-problem", pauses: "loop", reason: "The source host is unavailable." });
    } else {
      ctx.conditions?.end("source-host-problem");
    }
  },
  classifyCronJobs: (jobs) => jobs.map((job) => ({ job, dispatch: job.id.startsWith("loop") ? "loop" : "generic" })),
  dispatchLoop: async (id) => {
    appendFileSync(${JSON.stringify(file("loop.log"))}, id + "\\n");
    await ctx.runner("[Cron job: " + id + "] loop phase");
  },
})], {
  clock: { now: () => new Date(Date.now() + offset()) },
  pluginManagerFactory: (runtime) => ({
    runtime, stateDir: ${JSON.stringify(file("plugin-state"))}, ledgerFilename: "ledger.json",
    marketplaceManifestPath: (d) => d + "/marketplace.json",
    addMarketplace: ok, removeMarketplace: ok, updateMarketplace: ok,
    installPlugin: ok, uninstallPlugin: ok, updatePlugin: ok,
    readMarketplaceRegistry: () => ({}), readInstalledState: () => undefined,
    readMarketplacePluginVersion: () => undefined, childEnv: () => ({}),
  }),
});
`,
  );
}

class Harness {
  env: Record<string, string> = { ANTHROPIC_API_KEY: "bad-key" };
  jobs: Job[] = [];
  chatQueue: string[] = [];
  chatReplies = 0;
  rows: RunRow[] = [];
  /** Bodies of the condition reports the admin received, in order. */
  conditionReports: unknown[] = [];
  configFetches = 0;
  cronFetches = 0;
  /** Raw error-tracking envelopes. */
  envelopes: string[] = [];
  private out = "";
  private readonly server: ReturnType<typeof Bun.serve>;
  private proc: ReturnType<typeof Bun.spawn>;
  private readonly processEnv: Record<string, string>;
  /** What the fake admin answers GET /conditions with; 404 while absent. */
  private storedConditions?: unknown[];

  /** `env` is set both in the process and in the config the admin serves. */
  constructor(env: Record<string, string> = {}) {
    this.env = { ...this.env, ...env };
    writeStubs();
    writeDriver();
    this.advance(0);
    this.server = Bun.serve({ port: 0, fetch: (req) => this.route(req) });
    const url = `http://127.0.0.1:${this.server.port}`;
    this.processEnv = {
      PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
      HOME: file("home"),
      AGENT_HOME: file("agent-home"),
      SHIPWRIGHT_HEALTH_PORT: "0",
      SHIPWRIGHT_API_URL: url,
      SHIPWRIGHT_AGENT_API_KEY: "test-key",
      SHIPWRIGHT_AGENT_ID: AGENT_ID,
      SHIPWRIGHT_CHAT_SERVICE_URL: url,
      SHIPWRIGHT_CHAT_SERVICE_TOKEN: "chat-token",
      SHIPWRIGHT_CHAT_POLL_INTERVAL_MS: String(TICK_MS),
      SENTRY_DSN: `${url.replace("://", "://public@")}/1`,
      CODEX_MODEL: "stub-model",
      ...env,
    };
    this.proc = this.spawn();
  }

  private spawn() {
    // Task and tick numbers start over with each process.
    rmSync(file("ticks.log"), { force: true });
    // The running Bun itself: a version-manager shim found on PATH can add
    // seconds to every boot.
    const proc = Bun.spawn([process.execPath, file("driver.ts")], {
      cwd: join(import.meta.dir, ".."),
      env: this.processEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    for (const stream of [proc.stdout, proc.stderr]) {
      void this.pump(stream as ReadableStream<Uint8Array>);
    }
    return proc;
  }

  /** Kills the agent and boots it again against the same admin. */
  async restart() {
    this.proc.kill("SIGKILL");
    await this.proc.exited;
    this.proc = this.spawn();
  }

  /** Texts of the Slack messages sent so far, by any boot. */
  slackMessages = () =>
    lines("slack.log").map(
      (line) => JSON.parse(line) as { channel: string; text: string },
    );

  private async pump(stream: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    for await (const chunk of stream) this.out += decoder.decode(chunk);
  }

  private async route(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const agent = `/agents/${AGENT_ID}`;
    if (path.endsWith("/envelope/")) {
      const raw = Buffer.from(await req.arrayBuffer());
      const zipped = req.headers.get("content-encoding") === "gzip";
      this.envelopes.push((zipped ? gunzipSync(raw) : raw).toString());
      return Response.json({});
    }
    if (path === `${agent}/config`) {
      this.configFetches++;
      return Response.json({
        fixLinks: {
          modelLogin: "https://admin.example/model",
          githubLogin: "https://admin.example/github",
        },
        env: this.env,
        allowedTools: [],
        plugins: [],
        repos: [],
        cleanupAfterDays: 14,
      });
    }
    if (path === `${agent}/crons`) {
      this.cronFetches++;
      return Response.json(
        this.jobs.map((job) => ({
          name: job.id,
          enabled: true,
          parentCronId: null,
          prompt: "hello",
          channel: null,
          user: null,
          silent: true,
          preCheck: null,
          ...job,
        })),
      );
    }
    if (path === `${agent}/conditions` && req.method === "PUT") {
      const body = (await req.json()) as { conditions: unknown[] };
      this.conditionReports.push(body);
      this.storedConditions = body.conditions;
      return Response.json({});
    }
    if (path === `${agent}/conditions`) {
      return this.storedConditions
        ? Response.json({
            snapshot: { conditions: this.storedConditions },
          })
        : Response.json({ error: "not found" }, { status: 404 });
    }
    const run = /\/crons\/([^/]+)\/runs(\/|$)/.exec(path);
    if (run) {
      if (req.method === "POST") return Response.json({ run: { id: "r" } });
      this.rows.push({
        jobId: run[1] as string,
        body: (await req.json()) as Record<string, unknown>,
      });
      return Response.json({});
    }
    if (path === "/threads/claim-next") {
      const body = this.chatQueue.shift();
      if (body === undefined) return new Response(null, { status: 204 });
      return Response.json({
        thread: { id: "t1", kind: null },
        message: { id: "m1", threadId: "t1", role: "user", body },
      });
    }
    if (path.endsWith("/reply")) this.chatReplies++;
    if (path.includes("/reconcile") || path.startsWith("/threads/")) {
      return Response.json({});
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }

  output = () => this.out;

  /** Sets how far the child's condition clock runs ahead of real time. */
  advance(ms: number) {
    writeFileSync(file("offset"), String(ms));
  }

  skipped = () => this.rows.filter((r) => r.body.skipped === true);
  failed = () => this.rows.filter((r) => r.body.outcome === "failed");
  completed = (jobId: string) =>
    this.rows.filter(
      (r) => r.jobId === jobId && r.body.outcome === "completed",
    );

  /** Waits until the agent has applied a later config and cron list. */
  private async nextSyncs() {
    const config = this.configFetches + 2;
    const crons = this.cronFetches + 2;
    await until(
      "later syncs",
      () => this.configFetches >= config && this.cronFetches >= crons,
    );
  }

  /**
   * After later syncs, waits until every scheduled job has ticked `count` more
   * times and those ticks, with any runs they started, have finished. Every
   * tick of a job no longer scheduled has finished too.
   */
  async nextTicks(count = 1) {
    await this.nextSyncs();
    const mark = lines("ticks.log").length;
    await until("later ticks of every job", () => {
      const all = lines("ticks.log").map((line) => line.split(" "));
      const live = new Set<string>();
      for (const [event, id] of all) {
        if (event === "add") live.add(id as string);
        if (event === "stop") live.delete(id as string);
      }
      if (live.size !== this.jobs.length) return false;
      const ended = new Set(
        all.filter(([e]) => e === "end").map(([, , seq]) => Number(seq)),
      );
      const later = all.slice(mark).filter(([e]) => e === "start");
      let last = 0;
      for (const id of live) {
        const nth = later.filter(([, of]) => of === id)[count - 1];
        if (!nth) return false;
        last = Math.max(last, Number(nth[2]));
      }
      return all.every(
        ([event, id, seq]) =>
          event !== "start" ||
          (live.has(id as string) && Number(seq) > last) ||
          ended.has(Number(seq)),
      );
    });
  }

  /**
   * After later syncs, waits for two passes of the condition-message timer:
   * what the first one queued is sent before the second.
   */
  async nextMessagePasses() {
    await this.nextSyncs();
    const passes = lines("passes.log").length + 2;
    await until("message passes", () => lines("passes.log").length >= passes);
  }

  /** Boots, lets one scheduled run fail, then adds more jobs. */
  async pauseWith(laterJobs: string[]) {
    this.jobs = [{ id: "first", schedule: "*/5 * * * * *" }];
    await until("the first failed run", () => this.failed().length === 1);
    this.jobs = laterJobs.map((id) => ({ id, schedule: "* * * * * *" }));
    await until("the skipped run", () => this.skipped().length === 1);
  }

  /**
   * Unschedules every job and waits for their runs to finish. A login or runtime
   * change comes from config sync, which does not wait for cron sync: a job
   * still scheduled could run on the new one, fail and start the condition again.
   */
  async removeJobs() {
    this.jobs = [];
    await this.nextTicks();
  }

  async stop() {
    this.proc.kill("SIGKILL");
    await this.proc.exited;
    await this.server.stop(true);
  }
}

const start = (env?: Record<string, string>) => {
  harness = new Harness(env);
  return harness;
};

describe("scheduled runs while a model login is rejected", () => {
  it(
    "pauses after one failed run, records the outage once, and resumes when a sync brings a new login",
    async () => {
      const h = start();
      await h.pauseWith(["job-a", "job-b", "loop-a"]);
      await h.nextTicks();
      expect(lines("claude.log")).toHaveLength(1);
      expect(lines("loop.log")).toEqual([]);
      expect(h.failed()).toHaveLength(1);
      expect(h.skipped()).toHaveLength(1);
      expect(h.skipped()[0]?.body.skipReason).toBe(
        "condition:paused:model-login-rejected:claude",
      );

      // Run now and chat still go through; their 401 changes nothing.
      h.jobs = h.jobs.map((job) =>
        job.id === "job-b"
          ? { ...job, runRequestedAt: new Date().toISOString() }
          : job,
      );
      await until("the run-now run", () => h.failed().length === 2);
      expect(h.failed()[1]?.jobId).toBe("job-b");
      h.chatQueue.push("hello from chat");
      await until("the chat reply", () => h.chatReplies === 1);
      await h.nextTicks(2);
      expect(lines("claude.log")).toHaveLength(3);
      expect(h.skipped()).toHaveLength(1);

      const metric = () =>
        h.envelopes.join("\n").split('"agent_condition_paused"').length - 1;
      await until("the metric", () => metric() > 0);

      h.env = { ANTHROPIC_API_KEY: "good-key" };
      await until("runs after the new login", () =>
        ["job-a", "job-b"].every((id) => h.completed(id).length > 0),
      );
      await until("the loop", () => lines("loop.log").length > 0);
      expect(h.skipped()).toHaveLength(1);
      expect(metric()).toBe(1);
      const errorEvents = h.envelopes.filter((e) =>
        /^\{"type":"event"/m.test(e),
      );
      expect(errorEvents).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "reports the rejected login to the admin, then an empty list after recovery",
    async () => {
      const h = start();
      await h.pauseWith(["job-a"]);
      const rejected = {
        conditions: [
          {
            type: "model-login-rejected",
            runtime: "claude",
            startedAt: expect.any(String),
          },
        ],
      };
      await until("the condition report", () => h.conditionReports.length > 0);
      expect(h.conditionReports.at(-1)).toEqual(rejected);
      const reported = h.conditionReports.length;

      h.env = { ANTHROPIC_API_KEY: "good-key" };
      await until(
        "the report after recovery",
        () => h.conditionReports.length > reported,
      );
      expect(h.conditionReports.slice(reported)).toEqual([{ conditions: [] }]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "lets one run through each hour, and resumes when that run succeeds",
    async () => {
      const h = start();
      await h.pauseWith(["job-a", "job-b", "job-c"]);

      h.advance(HOUR_MS);
      await until("the hourly try", () => lines("claude.log").length > 1);
      await h.nextTicks();
      expect(lines("claude.log")).toHaveLength(2);
      expect(h.skipped()).toHaveLength(1);

      writeFileSync(file("accept"), "");
      await h.nextTicks();
      expect(lines("claude.log")).toHaveLength(2);
      h.advance(2 * HOUR_MS + 60_000);
      await until("all jobs", () =>
        ["job-a", "job-b", "job-c"].every((id) => h.completed(id).length > 0),
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "resumes after a successful direct message",
    async () => {
      const h = start();
      await h.pauseWith(["job-a"]);
      writeFileSync(file("accept"), "");
      await h.nextTicks();
      expect(lines("claude.log")).toHaveLength(1);

      h.chatQueue.push("hello from chat");
      await until("a scheduled run", () => h.completed("job-a").length > 0);
      expect(h.chatReplies).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a rejected Claude login does not pause Codex, and an extension's loop condition pauses only the loop",
    async () => {
      const h = start();
      await h.pauseWith(["job-a", "loop-a"]);
      h.env = { ...h.env, SHIPWRIGHT_AGENT_RUNTIME: "codex" };
      await until("codex runs", () => h.completed("job-a").length > 0);
      await until("the loop", () => lines("loop.log").length > 0);
      expect(lines("claude.log")).toHaveLength(1);

      writeFileSync(file("loop-condition"), "");
      await until("the loop's skipped run", () => h.skipped().length === 2);
      expect(h.skipped()[1]).toMatchObject({
        jobId: "loop-a",
        body: { skipReason: "condition:paused:source-host-problem" },
      });
      const loops = lines("loop.log").length;
      const generic = h.completed("job-a").length;
      await h.nextTicks();
      expect(lines("loop.log")).toHaveLength(loops);
      expect(h.completed("job-a").length).toBeGreaterThan(generic);

      rmSync(file("loop-condition"));
      await until("the loop again", () => lines("loop.log").length > loops);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a rejected Codex login pauses Codex and does not pause Claude",
    async () => {
      writeFileSync(file("reject-codex"), "");
      writeFileSync(file("accept"), "");
      const h = start({ SHIPWRIGHT_AGENT_RUNTIME: "codex" });
      await h.pauseWith(["job-a", "job-b"]);
      await h.nextTicks();
      expect(lines("codex.log")).toHaveLength(1);
      expect(lines("claude.log")).toEqual([]);
      expect(h.failed()).toHaveLength(1);
      expect(h.skipped()).toHaveLength(1);
      expect(h.skipped()[0]?.body.skipReason).toBe(
        "condition:paused:model-login-rejected:codex",
      );

      h.env = { ...h.env, SHIPWRIGHT_AGENT_RUNTIME: "claude" };
      await until("claude runs", () =>
        ["job-a", "job-b"].every((id) => h.completed(id).length > 0),
      );
      expect(lines("codex.log")).toHaveLength(1);
      expect(h.skipped()).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("messages about a rejected login", () => {
  it(
    "sends one when it starts and one when it ends, across restarts",
    async () => {
      const h = start({ FAKE_SLACK: "1", SLACK_ALERT_CHANNEL: "C-alerts" });
      await h.pauseWith(["job-a", "job-b"]);
      await until("the first message", () => h.slackMessages().length === 1);
      await until("the report", () => h.conditionReports.length > 0);
      expect(h.slackMessages()[0]).toEqual({
        channel: "C-alerts",
        text: "The Claude login was rejected. Scheduled runs are paused until it is replaced or works again. Fix it: https://admin.example/model",
      });

      // Two restarts with nothing run: the condition is carried both times.
      h.jobs = [];
      for (let i = 0; i < 2; i++) {
        const reported = h.conditionReports.length;
        await h.restart();
        await until(
          "a report after the restart",
          () => h.conditionReports.length > reported,
        );
        await h.nextMessagePasses();
        expect(h.conditionReports.at(-1)).toMatchObject({
          conditions: [{ type: "model-login-rejected", runtime: "claude" }],
        });
        expect(h.slackMessages()).toHaveLength(1);
      }

      // The login is still rejected: the same outage, so no new message.
      h.chatQueue.push("still broken");
      await until("the failed chat reply", () => h.chatReplies === 1);
      await h.nextMessagePasses();
      expect(h.slackMessages()).toHaveLength(1);

      await h.restart();
      writeFileSync(file("accept"), "");
      h.chatQueue.push("works now");
      await until("the recovery message", () => h.slackMessages().length === 2);
      await until(
        "the empty report",
        () => JSON.stringify(h.conditionReports.at(-1)) === '{"conditions":[]}',
      );
      await h.nextMessagePasses();
      expect(h.slackMessages().map((m) => m.text)[1]).toBe(
        "The Claude login works again. Scheduled runs have resumed.",
      );
      expect(h.slackMessages()).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "says a rejected login was replaced, not that it works",
    async () => {
      const h = start({ FAKE_SLACK: "1", SLACK_ALERT_CHANNEL: "C-alerts" });
      await h.pauseWith(["job-a"]);
      await until("the first message", () => h.slackMessages().length === 1);

      await h.removeJobs();
      h.env = { ...h.env, ANTHROPIC_API_KEY: "new-key" };
      await until("the end message", () => h.slackMessages().length === 2);
      expect(h.slackMessages()[1]?.text).toBe(
        "The Claude login was replaced. Scheduled runs have resumed and will show whether it works.",
      );
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    ["carried into a boot on another runtime", true],
    ["after a live switch to another runtime", false],
  ])(
    "ends a rejected login %s",
    async (_name, restart) => {
      const h = start({ FAKE_SLACK: "1", SLACK_ALERT_CHANNEL: "C-alerts" });
      await h.pauseWith(["job-a"]);
      await until("the first message", () => h.slackMessages().length === 1);
      await until("the report", () => h.conditionReports.length > 0);

      await h.removeJobs();
      h.env = { ...h.env, SHIPWRIGHT_AGENT_RUNTIME: "codex" };
      if (restart) await h.restart();
      await until("the end message", () => h.slackMessages().length === 2);
      await until(
        "the empty report",
        () => JSON.stringify(h.conditionReports.at(-1)) === '{"conditions":[]}',
      );
      expect(h.slackMessages()[1]?.text).toBe(
        "The agent no longer uses the Claude login. Scheduled runs have resumed.",
      );
    },
    TEST_TIMEOUT_MS,
  );
});
