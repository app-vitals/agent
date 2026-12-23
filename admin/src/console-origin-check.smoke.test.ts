/**
 * admin/src/console-origin-check.smoke.test.ts
 * Drives the console's unsafe flows through the same-origin middleware in
 * `enforce` mode. Each flow posts to the real route pattern with the headers
 * a browser sends for that kind of request, and the table records those
 * headers. The console has no htmx; its form posts are plain HTML forms.
 *
 * Headers recorded (Chromium, Firefox, Safari 16.4+): a same-origin form post
 * or fetch() sends `Sec-Fetch-Site: same-origin` and `Origin: <public origin>`;
 * `Sec-Fetch-Site: none` is only sent for user-initiated navigations, never a
 * POST. Older Safari sends `Origin` only, which the Origin match accepts.
 * No flow in the table is refused.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { consoleOriginCheck } from "./console-origin-check.ts";

const ORIGIN = "https://console.example.com";

type Method = "POST" | "DELETE";
interface Flow {
  name: string;
  method: Method;
  /** Route pattern as registered in admin-ui.ts. */
  pattern: string;
  /** A concrete request path for the pattern. */
  path: string;
  /** Extra headers the page script sets (not security-relevant). */
  extra?: Record<string, string>;
}

const FLOWS: Flow[] = [
  {
    name: "form post: create cron",
    method: "POST",
    pattern: "/admin/agents/:id/crons",
    path: "/admin/agents/a1/crons",
  },
  {
    name: "form post: toggle tool",
    method: "POST",
    pattern: "/admin/agents/:id/tools/:toolId/toggle",
    path: "/admin/agents/a1/tools/t1/toggle",
  },
  {
    name: "chat: new thread",
    method: "POST",
    pattern: "/admin/chat/:agentId/threads",
    path: "/admin/chat/a1/threads",
  },
  {
    name: "chat: send message (form)",
    method: "POST",
    pattern: "/admin/chat/:agentId/threads/:threadId/messages",
    path: "/admin/chat/a1/threads/th1/messages",
  },
  {
    name: "chat: send message (fetch json)",
    method: "POST",
    pattern: "/admin/chat/:agentId/threads/:threadId/messages.json",
    path: "/admin/chat/a1/threads/th1/messages.json",
    extra: { accept: "application/json" },
  },
  {
    name: "chat: attachment upload (multipart fetch)",
    method: "POST",
    pattern: "/admin/chat/:agentId/threads/:threadId/messages/upload",
    path: "/admin/chat/a1/threads/th1/messages/upload",
  },
  {
    name: "push: subscribe (fetch)",
    method: "POST",
    pattern: "/admin/chat/:agentId/push/subscribe",
    path: "/admin/chat/a1/push/subscribe",
    extra: { "content-type": "application/json" },
  },
  {
    name: "push: unsubscribe (fetch)",
    method: "POST",
    pattern: "/admin/chat/:agentId/push/unsubscribe",
    path: "/admin/chat/a1/push/unsubscribe",
    extra: { "content-type": "application/json" },
  },
  {
    name: "logout",
    method: "POST",
    pattern: "/admin/logout",
    path: "/admin/logout",
  },
  {
    name: "provisioning: create agent",
    method: "POST",
    pattern: "/admin/agents",
    path: "/admin/agents",
  },
  {
    name: "provisioning: connect chat app",
    method: "POST",
    pattern: "/admin/agents/:id/connect-slack",
    path: "/admin/agents/a1/connect-slack",
  },
  {
    name: "provisioning: app token step",
    method: "POST",
    pattern: "/admin/agents/:id/connect-slack/app-token",
    path: "/admin/agents/a1/connect-slack/app-token",
  },
  {
    name: "provisioning: sync manifest",
    method: "POST",
    pattern: "/admin/agents/:id/sync-manifest",
    path: "/admin/agents/a1/sync-manifest",
  },
  {
    name: "provisioning: connect code host",
    method: "POST",
    pattern: "/admin/agents/:id/connect-github",
    path: "/admin/agents/a1/connect-github",
  },
  {
    name: "provisioning: refresh cache (fetch)",
    method: "POST",
    pattern: "/admin/agents/:id/github-cache/refresh",
    path: "/admin/agents/a1/github-cache/refresh",
  },
];

/** What the browser attaches to a same-origin POST, by browser generation. */
const PROFILES: Record<string, Record<string, string>> = {
  "modern browser": { "sec-fetch-site": "same-origin", origin: ORIGIN },
  "pre-16.4 Safari": { origin: ORIGIN },
};

function buildApp(
  lines: string[],
  recorded: Map<string, Record<string, string | null>>,
): Hono {
  const app = new Hono();
  app.use(
    "/admin/*",
    consoleOriginCheck({
      mode: "enforce",
      appBaseUrl: ORIGIN,
      log: (l) => lines.push(l),
    }),
  );
  for (const f of FLOWS) {
    app.post(f.pattern, (c) => {
      recorded.set(f.name, {
        "sec-fetch-site": c.req.header("sec-fetch-site") ?? null,
        origin: c.req.header("origin") ?? null,
      });
      return c.text("ok");
    });
  }
  return app;
}

describe("console flows through the same-origin check (enforce)", () => {
  const source = readFileSync(
    new URL("./admin-ui.ts", import.meta.url),
    "utf8",
  );

  for (const f of FLOWS) {
    it(`${f.name}: route exists in the console`, () => {
      expect(source).toContain(`"${f.pattern}"`);
    });
  }

  for (const [profile, headers] of Object.entries(PROFILES)) {
    for (const f of FLOWS) {
      it(`${profile}: ${f.name} is not refused`, async () => {
        const lines: string[] = [];
        const recorded = new Map<string, Record<string, string | null>>();
        const res = await buildApp(lines, recorded).request(f.path, {
          method: f.method,
          headers: { ...headers, ...(f.extra ?? {}) },
        });
        expect(res.status).toBe(200);
        expect(lines).toHaveLength(0);
        expect(recorded.get(f.name)).toEqual({
          "sec-fetch-site": headers["sec-fetch-site"] ?? null,
          origin: ORIGIN,
        });
      });
    }
  }

  it("a cross-site form post to a console route is refused", async () => {
    const lines: string[] = [];
    const res = await buildApp(lines, new Map()).request("/admin/logout", {
      method: "POST",
      headers: {
        "sec-fetch-site": "cross-site",
        origin: "https://evil.example.net",
      },
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(lines[0] as string).reason).toBe("sec_fetch_cross_site");
  });

  it("the push webhook with its bearer token is exempt", async () => {
    const app = new Hono();
    app.use(
      "/admin/*",
      consoleOriginCheck({ mode: "enforce", appBaseUrl: ORIGIN }),
    );
    app.post("/admin/push/notify", (c) => c.text("ok"));
    const res = await app.request("/admin/push/notify", {
      method: "POST",
      headers: { authorization: "Bearer service-token" },
    });
    expect(res.status).toBe(200);
  });
});
