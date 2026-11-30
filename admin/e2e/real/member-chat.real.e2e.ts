/**
 * admin/e2e/real/member-chat.real.e2e.ts
 *
 * Real-service e2e, self-serve OFF: Chat for a member (member1, an
 * AgentMember of Alpha only) against the real admin app and real chat service
 * with seeded threads. The member can pick and use Alpha; direct URLs and
 * requests for another agent's threads and messages (reads and writes) are
 * refused, and the chat service is checked afterwards to prove nothing changed.
 */

import { expect, test } from "@playwright/test";
import { AGENTS, EMAILS, THREADS } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

const harness = new RealHarness({
  selfServe: false,
  adminPort: 3516,
  chatPort: 3517,
});

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  test.setTimeout(240_000);
  await harness.start();
});
test.afterAll(async () => {
  await harness.stop();
});

const REFUSED = [403, 404];

test.describe("member, self-serve off: chat", () => {
  test("picker lists only the member's agents", async ({ page, context }) => {
    await harness.signIn(context, EMAILS.member1);
    await page.goto(`${harness.adminUrl}/admin/chat`);
    const options = await page.locator("#agentId option").allTextContents();
    expect(options.filter((o) => o.trim() && !o.includes("select"))).toEqual([
      AGENTS.alpha.name,
    ]);
  });

  test("member uses chat on their agent: threads, read, send, new thread", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    await page.goto(`${harness.adminUrl}/admin/chat`);
    await page.locator("#agentId").selectOption(AGENTS.alpha.id);
    await expect(page).toHaveURL(new RegExp(`agentId=${AGENTS.alpha.id}`));
    await expect(page.getByText(THREADS.alpha.title)).toBeVisible();
    // Another agent's threads never appear in the list.
    await expect(page.getByText(THREADS.beta.title)).toHaveCount(0);
    await expect(page.getByText(THREADS.gamma.title)).toHaveCount(0);

    await page.getByText(THREADS.alpha.title).click();
    await expect(page.getByText(THREADS.alpha.message)).toBeVisible();

    await page.locator("#message-input").fill("hello from the member");
    await page.locator("#send-btn").click();
    await expect(page.getByText("hello from the member")).toBeVisible();

    const alphaThread = await harness.threadIdByTitle(THREADS.alpha.title);
    await expect
      .poll(async () =>
        (await harness.chatMessages(alphaThread)).map((m) => m.body),
      )
      .toContain("hello from the member");

    // Create a new thread through the UI form.
    await page.goto(
      `${harness.adminUrl}/admin/chat?agentId=${AGENTS.alpha.id}`,
    );
    await page.locator('input[name="title"]').first().fill("Member new thread");
    await page
      .getByRole("button", { name: /new thread|create|start/i })
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/admin/chat/${AGENTS.alpha.id}/threads/`),
    );
    const created = (await harness.chatThreads()).find(
      (t) => t.title === "Member new thread",
    );
    expect(created?.agentId).toBe(AGENTS.alpha.id);
  });

  for (const key of ["beta", "gamma"] as const) {
    const agent = AGENTS[key];
    const seeded = THREADS[key];

    test(`${agent.name}: chat reads are refused`, async ({ page, context }) => {
      await harness.signIn(context, EMAILS.member1);
      const base = harness.adminUrl;
      const threadId = await harness.threadIdByTitle(seeded.title);

      // Picking another agent in the Chat page.
      const picked = await page.goto(`${base}/admin/chat?agentId=${agent.id}`);
      expect(REFUSED).toContain(picked?.status());
      await expect(page.getByText(seeded.title)).toHaveCount(0);

      // Its thread, under its own agent id and under the member's agent id.
      for (const agentId of [agent.id, AGENTS.alpha.id]) {
        const path = `/admin/chat/${agentId}/threads/${threadId}`;
        const res = await page.goto(`${base}${path}`);
        expect(REFUSED, path).toContain(res?.status());
        await expect(page.getByText(seeded.message)).toHaveCount(0);

        const att = await context.request.get(
          `${base}${path}/messages/anything/attachment`,
        );
        expect(REFUSED, `attachment ${path}`).toContain(att.status());
      }
    });

    test(`${agent.name}: chat writes are refused and change nothing`, async ({
      context,
    }) => {
      await harness.signIn(context, EMAILS.member1);
      const base = harness.adminUrl;
      const threadId = await harness.threadIdByTitle(seeded.title);
      const before = await harness.chatThreads();

      const posts: [string, Record<string, string>][] = [
        [`/admin/chat/${agent.id}/threads`, { title: "pwn thread" }],
      ];
      for (const agentId of [agent.id, AGENTS.alpha.id]) {
        const t = `/admin/chat/${agentId}/threads/${threadId}`;
        posts.push(
          [`${t}/messages`, { body: "pwn message" }],
          [`${t}/messages/upload`, { body: "pwn upload" }],
          [`${t}/rename`, { title: "pwned title" }],
          [`${t}/delete`, {}],
        );
      }
      for (const [path, form] of posts) {
        const res = await context.request.post(`${base}${path}`, {
          form,
          maxRedirects: 0,
        });
        expect(REFUSED, `POST ${path}`).toContain(res.status());
      }

      // The chat service is unchanged: same threads, titles, one message.
      const after = await harness.chatThreads();
      expect(after.map((t) => [t.id, t.agentId, t.title]).sort()).toEqual(
        before.map((t) => [t.id, t.agentId, t.title]).sort(),
      );
      expect((await harness.chatMessages(threadId)).map((m) => m.body)).toEqual(
        [seeded.message],
      );
    });
  }
});
