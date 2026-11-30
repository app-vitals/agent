/**
 * admin/e2e/real/fixture.ts
 *
 * Shared plumbing for the real-service specs: boots harness.ts (a bun process;
 * Playwright's node runner only spawns it), signs a context in with a minted
 * admin_session cookie, and reads chat state straight from the real chat
 * service so specs can prove a refused request changed nothing.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext } from "@playwright/test";
import { CHAT_ADMIN_TOKEN, SESSION_COOKIE } from "./constants.ts";
import { mintSessionCookie } from "./session.ts";

export interface RealMode {
  selfServe: boolean;
  adminPort: number;
  chatPort: number;
}

export interface ChatThreadRow {
  id: string;
  agentId: string;
  title: string | null;
}

export interface ChatMessageRow {
  id: string;
  role: string;
  body: string;
}

export class RealHarness {
  readonly adminUrl: string;
  readonly chatUrl: string;
  private proc: ChildProcess | null = null;

  constructor(private readonly mode: RealMode) {
    this.adminUrl = `http://localhost:${mode.adminPort}`;
    this.chatUrl = `http://localhost:${mode.chatPort}`;
  }

  async start(): Promise<void> {
    const proc = spawn(
      "bun",
      ["run", resolve(dirname(fileURLToPath(import.meta.url)), "harness.ts")],
      {
        env: {
          ...process.env,
          ADMIN_E2E_SELF_SERVE: this.mode.selfServe ? "on" : "off",
          ADMIN_E2E_PORT: String(this.mode.adminPort),
          ADMIN_E2E_CHAT_PORT: String(this.mode.chatPort),
        },
        stdio: "pipe",
      },
    );
    this.proc = proc;
    let ready: () => void = () => {};
    let failed: (e: Error) => void = () => {};
    const up = new Promise<void>((res, rej) => {
      ready = res;
      failed = rej;
    });
    proc.stdout?.on("data", (d: Buffer) => {
      if (d.toString().includes("real harness up")) ready();
    });
    proc.stderr?.on("data", (d: Buffer) =>
      console.error("[real-harness]", d.toString().trim()),
    );
    proc.on("exit", (code) => failed(new Error(`harness exited ${code}`)));
    await up;
  }

  async stop(): Promise<void> {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    const exited = new Promise<void>((r) => p.once("exit", () => r()));
    p.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))]);
  }

  async signIn(context: BrowserContext, email: string): Promise<void> {
    await context.addCookies([
      {
        name: SESSION_COOKIE,
        value: await mintSessionCookie(email),
        url: this.adminUrl,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
  }

  private chatFetch(path: string): Promise<Response> {
    return fetch(`${this.chatUrl}${path}`, {
      headers: { Authorization: `Bearer ${CHAT_ADMIN_TOKEN}` },
    });
  }

  /** Every thread in the real chat service (all agents). */
  async chatThreads(): Promise<ChatThreadRow[]> {
    const res = await this.chatFetch("/threads?limit=200");
    return ((await res.json()) as { threads: ChatThreadRow[] }).threads;
  }

  async chatMessages(threadId: string): Promise<ChatMessageRow[]> {
    const res = await this.chatFetch(`/threads/${threadId}/messages`);
    return ((await res.json()) as { messages: ChatMessageRow[] }).messages;
  }

  /** Id of the seeded thread with this exact title. */
  async threadIdByTitle(title: string): Promise<string> {
    const found = (await this.chatThreads()).find((t) => t.title === title);
    if (!found) throw new Error(`seeded thread not found: ${title}`);
    return found.id;
  }
}
