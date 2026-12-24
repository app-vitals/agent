/**
 * chat/src/authorship.smoke.test.ts
 *
 * Smoke tests for the admin-only authorship fields: only an admin token may
 * set a message's author/origin or a thread's creator/origin. An agent token
 * that sets any of them is refused with 403 and nothing is stored.
 */

import { describe, expect, it } from "bun:test";
import { createChatServiceApp } from "./app.ts";
import {
  fakeAdminTokenService,
  fakeAgentTokenService,
  fakeMessageService,
  fakeThreadService,
} from "./test-support/test-fakes.ts";

const AGENT_ID = "agent-1";

const AGENT = {
  Authorization: "Bearer agent-token",
  "content-type": "application/json",
};
const ADMIN = {
  Authorization: "Bearer admin-token",
  "content-type": "application/json",
};

function agentApp(
  ts: ReturnType<typeof fakeThreadService>,
  ms: ReturnType<typeof fakeMessageService>,
) {
  return createChatServiceApp({
    tokenService: fakeAgentTokenService("agent-token", AGENT_ID),
    threadService: ts,
    messageService: ms,
  });
}

function adminApp(
  ts: ReturnType<typeof fakeThreadService>,
  ms: ReturnType<typeof fakeMessageService>,
) {
  return createChatServiceApp({
    tokenService: fakeAdminTokenService("admin-token"),
    threadService: ts,
    messageService: ms,
  });
}

describe("POST /threads/:id/messages — authorship fields", () => {
  for (const field of ["authorEmail", "authorName", "origin"] as const) {
    it(`refuses an agent token that sets ${field} and stores nothing`, async () => {
      const ts = fakeThreadService();
      const ms = fakeMessageService();
      const thread = await ts.create({ agentId: AGENT_ID });
      const value = field === "origin" ? "mcp" : "sam@example.com";

      const res = await agentApp(ts, ms).request(
        `/threads/${thread.id}/messages`,
        {
          method: "POST",
          headers: AGENT,
          body: JSON.stringify({ role: "user", body: "hi", [field]: value }),
        },
      );

      expect(res.status).toBe(403);
      expect(ms._messages).toHaveLength(0);
    });
  }

  it("lets an agent token create a message without authorship", async () => {
    const ts = fakeThreadService();
    const ms = fakeMessageService();
    const thread = await ts.create({ agentId: AGENT_ID });

    const res = await agentApp(ts, ms).request(
      `/threads/${thread.id}/messages`,
      {
        method: "POST",
        headers: AGENT,
        body: JSON.stringify({ role: "user", body: "hi" }),
      },
    );

    expect(res.status).toBe(201);
    expect(ms._messages[0]?.authorEmail).toBeNull();
  });

  it("stores admin-token authorship", async () => {
    const ts = fakeThreadService();
    const ms = fakeMessageService();
    const thread = await ts.create({ agentId: AGENT_ID });

    const res = await adminApp(ts, ms).request(
      `/threads/${thread.id}/messages`,
      {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({
          role: "user",
          body: "hi",
          authorEmail: "sam@example.com",
          authorName: "Sam",
          origin: "mcp",
        }),
      },
    );

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      authorEmail: "sam@example.com",
      authorName: "Sam",
      origin: "mcp",
    });
  });

  it("rejects an unknown origin with 400 and stores nothing", async () => {
    const ts = fakeThreadService();
    const ms = fakeMessageService();
    const thread = await ts.create({ agentId: AGENT_ID });

    const res = await adminApp(ts, ms).request(
      `/threads/${thread.id}/messages`,
      {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ role: "user", body: "hi", origin: "slack" }),
      },
    );

    expect(res.status).toBe(400);
    expect(ms._messages).toHaveLength(0);
  });

  it("refuses an agent-token reply that sets authorship", async () => {
    const ts = fakeThreadService();
    const ms = fakeMessageService();
    const thread = await ts.create({ agentId: AGENT_ID });
    const user = await ms.create(thread.id, { role: "user", body: "q" });

    const res = await agentApp(ts, ms).request(
      `/threads/${thread.id}/messages/${user.id}/reply`,
      {
        method: "POST",
        headers: AGENT,
        body: JSON.stringify({ body: "a", origin: "mcp" }),
      },
    );

    expect(res.status).toBe(403);
    expect(ms._messages).toHaveLength(1);
    expect(ms._messages[0]?.repliedAt).toBeNull();
  });
});

describe("POST /threads — creator fields", () => {
  for (const field of ["createdByEmail", "origin"] as const) {
    it(`refuses an agent token that sets ${field} and stores nothing`, async () => {
      const ts = fakeThreadService();
      const ms = fakeMessageService();
      const value = field === "origin" ? "mcp" : "sam@example.com";

      const res = await agentApp(ts, ms).request("/threads", {
        method: "POST",
        headers: AGENT,
        body: JSON.stringify({ agentId: AGENT_ID, [field]: value }),
      });

      expect(res.status).toBe(403);
      expect(ts._threads).toHaveLength(0);
    });
  }

  it("stores admin-token creator and origin", async () => {
    const ts = fakeThreadService();
    const ms = fakeMessageService();

    const res = await adminApp(ts, ms).request("/threads", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({
        agentId: AGENT_ID,
        createdByEmail: "sam@example.com",
        origin: "console",
      }),
    });

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      createdByEmail: "sam@example.com",
      origin: "console",
    });
  });

  it("rejects an unknown thread origin with 400", async () => {
    const ts = fakeThreadService();
    const ms = fakeMessageService();

    const res = await adminApp(ts, ms).request("/threads", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ agentId: AGENT_ID, origin: "slack" }),
    });

    expect(res.status).toBe(400);
    expect(ts._threads).toHaveLength(0);
  });

  it("treats creator and origin as immutable on PATCH", async () => {
    const ts = fakeThreadService();
    const ms = fakeMessageService();
    const thread = await ts.create({ agentId: AGENT_ID });

    const res = await adminApp(ts, ms).request(`/threads/${thread.id}`, {
      method: "PATCH",
      headers: ADMIN,
      body: JSON.stringify({ createdByEmail: "x@example.com" }),
    });

    expect(res.status).toBe(400);
    expect(ts._threads[0]?.createdByEmail).toBeNull();
  });
});
