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
let cleaned = false;

async function cleanup(): Promise<void> {
  if (cleaned) return;
  cleaned = true;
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
      await sql.unsafe(`CREATE DATABASE ${quoteIdent(name)}`);
      created.push(name);
    }
  } finally {
    await sql.close();
  }

  const env = {
    DATABASE_URL_ADMIN_TEST: urls.admin,
    DATABASE_URL_SHIPWRIGHT_ADMIN: urls.admin,
    DATABASE_URL_SHIPWRIGHT_CHAT: urls.chat,
  };
  const migrations: [string[], string][] = [
    [
      ["bunx", "prisma", "migrate", "deploy", "--schema=prisma/schema"],
      `${root}admin`,
    ],
    [["bunx", "prisma", "migrate", "deploy"], `${root}chat`],
  ];
  let migrated = true;
  for (const [cmd, cwd] of migrations) {
    const rc = await run(cmd, cwd, env);
    if (rc !== 0) {
      log(`migration failed (exit ${rc})`);
      code = rc;
      migrated = false;
      break;
    }
  }
  if (migrated) {
    code = await run(
      ["bun", "run", "test:integration", ...process.argv.slice(2)],
      root,
      env,
    );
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
