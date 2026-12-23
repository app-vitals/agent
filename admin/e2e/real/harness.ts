/**
 * admin/e2e/real/harness.ts
 *
 * Starts the REAL admin app (admin/src/main.ts) and the REAL chat service
 * (chat/src/main.ts) from environment variables only, against temporary
 * Postgres databases created on the server named by ADMIN_E2E_PG_URL (a CI
 * `services: postgres` container with throwaway credentials). Each app runs
 * its own `prisma migrate deploy` boot preflight. Kubernetes provisioning is
 * off and Google sign-in is unconfigured: specs sign in by minting a session
 * cookie (see session.ts), so no sign-in route is added or exercised.
 *
 * `selfServe` toggles SHIPWRIGHT_SELF_SERVE_ENABLED so the same specs can run
 * with the flag off and on.
 *
 * Library: `startHarness({ selfServe, adminPort, chatPort })`.
 * CLI: `ADMIN_E2E_SELF_SERVE=on bun admin/e2e/real/harness.ts` runs until
 * SIGTERM and prints the base URL.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import pg from "pg";
import { CHAT_ADMIN_TOKEN, EMAILS, SESSION_SECRET } from "./constants.ts";
import { seedAdminDb, seedChatService } from "./seed.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const DEFAULT_PG_URL = "postgres://postgres:postgres@localhost:5432/postgres";

export interface HarnessOptions {
  selfServe: boolean;
  adminPort: number;
  chatPort: number;
  /** Server (any database on it) used to create the temporary databases. */
  pgUrl?: string;
}

export interface Harness {
  adminUrl: string;
  chatUrl: string;
  stop(): Promise<void>;
}

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

async function waitFor(url: string, proc: ChildProcess, label: string) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`${label} exited early with code ${proc.exitCode}`);
    }
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${label} did not become healthy at ${url}`);
}

function launch(
  label: string,
  script: string,
  env: Record<string, string>,
  preload?: string,
): ChildProcess {
  const args = preload
    ? ["run", "--preload", preload, script]
    : ["run", script];
  const proc = spawn("bun", args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: "pipe",
  });
  const relay = (stream: "log" | "error") => (data: Buffer) => {
    const msg = data.toString().trim();
    if (msg) console[stream](`[${label}]`, msg);
  };
  proc.stdout?.on("data", relay("log"));
  proc.stderr?.on("data", relay("error"));
  return proc;
}

export async function startHarness(opts: HarnessOptions): Promise<Harness> {
  const pgUrl = opts.pgUrl ?? process.env.ADMIN_E2E_PG_URL ?? DEFAULT_PG_URL;
  const suffix = randomBytes(4).toString("hex");
  const adminDb = `admin_e2e_${suffix}`;
  const chatDb = `chat_e2e_${suffix}`;

  const root = new pg.Client({ connectionString: pgUrl });
  await root.connect();
  await root.query(`CREATE DATABASE ${adminDb}`);
  await root.query(`CREATE DATABASE ${chatDb}`);

  const procs: ChildProcess[] = [];
  const stop = async (): Promise<void> => {
    for (const p of procs) p.kill("SIGTERM");
    await Promise.all(
      procs.map(
        (p) =>
          new Promise<void>((done) => {
            if (p.exitCode !== null) return done();
            p.once("exit", () => done());
            setTimeout(done, 5_000);
          }),
      ),
    );
    await root.query(`DROP DATABASE IF EXISTS ${adminDb} WITH (FORCE)`);
    await root.query(`DROP DATABASE IF EXISTS ${chatDb} WITH (FORCE)`);
    await root.end();
  };

  try {
    const adminUrl = `http://localhost:${opts.adminPort}`;
    const chatUrl = `http://localhost:${opts.chatPort}`;

    const chat = launch("e2e-chat", "chat/src/main.ts", {
      PORT: String(opts.chatPort),
      DATABASE_URL_SHIPWRIGHT_CHAT: withDatabase(pgUrl, chatDb),
      CHAT_SEED_ADMIN_TOKEN: CHAT_ADMIN_TOKEN,
    });
    procs.push(chat);

    // The admin boot preflight migrates its database; the seed needs the
    // schema, so migrate first (idempotent: the boot run is then a no-op).
    const adminDbUrl = withDatabase(pgUrl, adminDb);
    await migrateAdmin(adminDbUrl);
    await seedAdminDb(adminDbUrl);

    const admin = launch(
      "e2e-admin",
      "admin/src/main.ts",
      {
        PORT: String(opts.adminPort),
        DATABASE_URL_SHIPWRIGHT_ADMIN: adminDbUrl,
        SHIPWRIGHT_SESSION_SECRET: SESSION_SECRET,
        SHIPWRIGHT_ADMIN_ALLOWED_EMAILS: EMAILS.admin,
        SHIPWRIGHT_ADMIN_APP_BASE_URL: adminUrl,
        // The specs' `context.request` calls carry neither Sec-Fetch-Site nor
        // Origin, which the default (enforce) refuses with 403 and would
        // satisfy the role-check specs that expect 403. The origin check has
        // its own unit and smoke coverage.
        SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK: "off",
        SHIPWRIGHT_SELF_SERVE_ENABLED: opts.selfServe ? "enabled" : "disabled",
        SHIPWRIGHT_K8S_PROVISIONING: "disabled",
        SHIPWRIGHT_CHAT_SERVICE_URL: chatUrl,
        SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN: CHAT_ADMIN_TOKEN,
        SHIPWRIGHT_SPECIALTIES_DIR: resolve(
          REPO_ROOT,
          "admin/e2e/fixtures/specialties",
        ),
        SHIPWRIGHT_DEFAULT_AGENT_TYPE: "specialist",
        // Throwaway 32-byte hex key so the owner journeys can store a private key.
        SHIPWRIGHT_ENCRYPTION_KEY: "e".repeat(64),
        NODE_ENV: "test",
      },
      resolve(import.meta.dir, "fake-registry.preload.ts"),
    );
    procs.push(admin);

    await Promise.all([
      waitFor(`${chatUrl}/health`, chat, "chat"),
      waitFor(`${adminUrl}/health`, admin, "admin"),
    ]);
    await seedChatService(chatUrl);
    return { adminUrl, chatUrl, stop };
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }
}

async function migrateAdmin(databaseUrl: string): Promise<void> {
  const proc = spawn(
    "bunx",
    ["prisma", "migrate", "deploy", "--schema=prisma/schema"],
    {
      cwd: resolve(REPO_ROOT, "admin"),
      env: { ...process.env, DATABASE_URL_SHIPWRIGHT_ADMIN: databaseUrl },
      stdio: "pipe",
    },
  );
  let err = "";
  proc.stderr?.on("data", (d: Buffer) => {
    err += d.toString();
  });
  const code = await new Promise<number | null>((r) => proc.on("exit", r));
  if (code !== 0) throw new Error(`admin migrate failed: ${err}`);
}

if (import.meta.main) {
  const harness = await startHarness({
    selfServe: process.env.ADMIN_E2E_SELF_SERVE === "on",
    adminPort: Number(process.env.ADMIN_E2E_PORT ?? 3510),
    chatPort: Number(process.env.ADMIN_E2E_CHAT_PORT ?? 3511),
  });
  console.log(`[admin-e2e] real harness up: ${harness.adminUrl}`);
  const shutdown = () => harness.stop().then(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
