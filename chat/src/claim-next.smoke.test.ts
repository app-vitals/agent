/**
 * chat/src/claim-next.smoke.test.ts
 *
 * Smoke tests for POST /threads/claim-next — the cross-thread claim the
 * agent's chat poll loop uses. Runs in-process via app.request() against the
 * in-memory fakes; the locking semantics are covered by
 * message-service-claim-next.integration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { createChatServiceApp } from "./app.ts";
import {
  fakeAdminTokenService,
  fakeAgentTokenService,
  fakeMessageService,
  fakeThreadService,
} from "./test-support/test-fakes.ts";

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";
const AGENT_ID = "agent-1";

async function setup(tokenService = fakeAgentTokenService(AGENT_TOKEN)) {
  const threadService = fakeThreadService();
  const messageService = fakeMessageService([], threadService._threads);
  const app = createChatServiceApp({
    tokenService,
    threadService,
    messageService,
  });
  return { app, threadService, messageService };
}

describe("POST /threads/claim-next", () => {
  it("claims the oldest queued message across the agent's threads and returns it with the thread id and kind", async () => {
    const { app, threadService, messageService } = await setup();
    const mine = await threadService.create({ agentId: AGENT_ID, kind: "ask" });
    const other = await threadService.create({ agentId: "other-agent" });
    await messageService.create(other.id, { role: "user", body: "not mine" });
    const queued = await messageService.create(mine.id, {
      role: "user",
      body: "hello",
    });

    const res = await app.request("/threads/claim-next", {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      message: { id: string; claimedBy: string; attachmentBytes?: unknown };
      thread: { id: string; kind: string | null };
    };
    expect(body.message.id).toBe(queued.id);
    expect(body.message.claimedBy).toBe(AGENT_ID);
    expect(body.message.attachmentBytes).toBeUndefined();
    expect(body.thread).toEqual({ id: mine.id, kind: "ask" });
  });

  it("returns 204 with no body when nothing is queued", async () => {
    const { app, threadService } = await setup();
    await threadService.create({ agentId: AGENT_ID });

    const res = await app.request("/threads/claim-next", {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
  });

  it("requires an agentId query param for an admin token and claims as admin", async () => {
    const { app, threadService, messageService } = await setup(
      fakeAdminTokenService(ADMIN_TOKEN),
    );
    const t = await threadService.create({ agentId: AGENT_ID });
    await messageService.create(t.id, { role: "user", body: "hi" });

    const missing = await app.request("/threads/claim-next", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(missing.status).toBe(400);

    const res = await app.request(`/threads/claim-next?agentId=${AGENT_ID}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { message: { claimedBy: string } };
    expect(body.message.claimedBy).toBe("admin");
  });

  it("ignores the agentId query param for an agent token", async () => {
    const { app, threadService, messageService } = await setup();
    const t = await threadService.create({ agentId: "other-agent" });
    await messageService.create(t.id, { role: "user", body: "not mine" });

    const res = await app.request("/threads/claim-next?agentId=other-agent", {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(res.status).toBe(204);
  });

  it("does not shadow the /threads/:id routes", async () => {
    const { app, threadService } = await setup();
    const t = await threadService.create({ agentId: AGENT_ID });

    const res = await app.request(`/threads/${t.id}`, {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(res.status).toBe(200);
  });
});
