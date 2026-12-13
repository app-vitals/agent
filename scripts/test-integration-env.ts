/**
 * `bun run test:integration:env [bun test args...]`
 *
 * Runs the integration layer against a Postgres server given by DATABASE_URL
 * (an empty scratch database on a server where databases can be created).
 * Creates one admin and one chat database next to it (unique per run), applies
 * the Prisma migrations, runs `bun run test:integration` with the env vars the
 * CI integration job sets, then drops both databases on success, failure,
 * SIGINT and SIGTERM. Never prints a connection string.
 */
import { SQL } from "bun";
import {
  buildRunPlan,
  databaseNameOf,
  deriveDatabaseNames,
  quoteIdent,
  redact,
  urlForDatabase,
} from "./integration-env";

const root = new URL("..", import.meta.url).pathname;
const adminUrl = process.env.DATABASE_URL;
if (!adminUrl) {
  console.error("test:integration:env: DATABASE_URL is not set");
  process.exit(2);
}

let secrets: string[] = [adminUrl];
const log = (msg: string) => console.error(redact(msg, secrets));

let names: { admin: string; chat: string };
let urls: { admin: string; chat: string };
try {
  const suffix = `${process.pid.toString(36)}${crypto.randomUUID().slice(0, 8).replaceAll("-", "")}`;
  names = deriveDatabaseNames(databaseNameOf(adminUrl), suffix);
  urls = {
    admin: urlForDatabase(adminUrl, names.admin),
    chat: urlForDatabase(adminUrl, names.chat),
  };
} catch {
  console.error("test:integration:env: DATABASE_URL is not a valid URL");
  process.exit(2);
}
secrets = [adminUrl, urls.admin, urls.chat];

const created: string[] = [];
let child: ReturnType<typeof Bun.spawn> | undefined;
let cleaning: Promise<void> | undefined;
let shuttingDown = false;

// The signal handler and the main `finally` share one in-flight cleanup, so
// whichever calls second still waits for the drops before process.exit.
const cleanup = (): Promise<void> => (cleaning ??= dropCreated());

async function dropCreated(): Promise<void> {
  if (created.length === 0) return;
  const sql = new SQL(adminUrl as string);
  try {
    for (const name of created) {
      try {
        await sql.unsafe(
          `DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`,
        );
      } catch (err) {
        log(
          `failed to drop ${name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } finally {
    await sql.close();
  }
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    shuttingDown = true;
    child?.kill(sig);
    void cleanup().finally(() => process.exit(sig === "SIGINT" ? 130 : 143));
  });
}

async function run(
  cmd: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<number> {
  child = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const pump = async (
    s: ReadableStream<Uint8Array>,
    out: NodeJS.WriteStream,
  ) => {
    const dec = new TextDecoder();
    for await (const chunk of s)
      out.write(redact(dec.decode(chunk, { stream: true }), secrets));
  };
  const proc = child;
  await Promise.all([
    pump(proc.stdout as ReadableStream<Uint8Array>, process.stdout),
    pump(proc.stderr as ReadableStream<Uint8Array>, process.stderr),
  ]);
  return await proc.exited;
}

let code = 1;
try {
  const sql = new SQL(adminUrl);
  try {
    for (const name of [names.admin, names.chat]) {
      if (shuttingDown) break;
      // Record before creating: a signal mid-CREATE still drops it (cleanup
      // uses DROP IF EXISTS, so a never-created name is harmless).
      created.push(name);
      await sql.unsafe(`CREATE DATABASE ${quoteIdent(name)}`);
    }
  } finally {
    await sql.close();
  }

  if (shuttingDown) throw new Error("interrupted");
  const plan = buildRunPlan(root, urls, process.argv.slice(2));
  let migrated = true;
  for (const { cmd, cwd } of plan.migrations) {
    const rc = await run(cmd, cwd, plan.env);
    if (rc !== 0) {
      log(`migration failed (exit ${rc})`);
      code = rc;
      migrated = false;
      break;
    }
  }
  if (migrated) {
    // Test-only hook: replaces the test command so the integration test can
    // force a deterministic failure without re-running the whole suite.
    const override = process.env.INTEGRATION_ENV_TEST_COMMAND;
    const testCmd = override ? ["sh", "-c", override] : plan.test.cmd;
    code = await run(testCmd, plan.test.cwd, plan.env);
  }
} catch (err) {
  log(
    `test:integration:env failed: ${err instanceof Error ? err.message : String(err)}`,
  );
  code = 1;
} finally {
  await cleanup();
}
process.exit(code);
