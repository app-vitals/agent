/**
 * admin/e2e/real/member-access-self-serve.real.e2e.ts
 *
 * Real-service e2e, self-serve ON: a member (member1, an AgentMember of Alpha
 * only) stays limited. They see only their agent, cannot open the Account or
 * owner-only pages, and cannot create agents, even though self-serve is on.
 */

import { expect, test } from "@playwright/test";
import { AGENTS, EMAILS } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

const harness = new RealHarness({
  selfServe: true,
  adminPort: 3522,
  chatPort: 3523,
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

test.describe("member, self-serve on", () => {
  test("Agents list shows only the member's agents", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    await page.goto(`${harness.adminUrl}/admin/agents`);
    await expect(page.getByText(AGENTS.alpha.name).first()).toBeVisible();
    await expect(page.getByText(AGENTS.beta.name)).toHaveCount(0);
    await expect(page.getByText(AGENTS.gamma.name)).toHaveCount(0);
    await expect(page.locator('a[href="/admin/agents/new"]')).toHaveCount(0);

    const res = await context.request.get(`${harness.adminUrl}/agents`);
    const ids = ((await res.json()) as { id: string }[]).map((a) => a.id);
    expect(ids).toEqual([AGENTS.alpha.id]);
  });

  test("Account and owner-only pages are not offered and are refused", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    const base = harness.adminUrl;
    await page.goto(`${base}/admin/agents`);
    for (const href of [
      "/admin/settings/github-enterprise",
      "/admin/settings/templates",
      "/admin/settings/slack-config-token",
      "/admin/accounts",
      "/admin/account",
    ]) {
      await expect(page.locator(`a[href^="${href}"]`)).toHaveCount(0);
    }
    for (const path of [
      "/admin/account",
      "/admin/settings/templates",
      "/admin/settings/slack-config-token",
      "/admin/settings/github-enterprise",
      "/admin/accounts",
    ]) {
      const res = await page.goto(`${base}${path}`);
      expect(REFUSED, path).toContain(res?.status());
      await expect(page.locator("nav.settings-sidebar")).toHaveCount(0);
      await expect(page.getByText("Account One")).toHaveCount(0);
    }
    for (const path of [
      "/admin/account/name",
      "/admin/settings/templates/items",
    ]) {
      const res = await context.request.post(`${base}${path}`, {
        form: { name: "pwned" },
        maxRedirects: 0,
      });
      expect(REFUSED, `POST ${path}`).toContain(res.status());
    }
  });

  test("a member cannot create agents", async ({ page, context }) => {
    await harness.signIn(context, EMAILS.member1);
    const base = harness.adminUrl;
    const form = await page.goto(`${base}/admin/agents/new`);
    expect(REFUSED).toContain(form?.status());
    const post = await context.request.post(`${base}/admin/agents`, {
      form: { name: "Hax Agent", type: "specialist", repos: "evil-org/pwn" },
      maxRedirects: 0,
    });
    expect(REFUSED).toContain(post.status());
    const api = await context.request.post(`${base}/agents`, {
      data: { name: "Hax Agent Two", specialty: "specialist" },
    });
    expect(REFUSED).toContain(api.status());
  });

  test("no agent was created", async ({ context }) => {
    await harness.signIn(context, EMAILS.admin);
    const res = await context.request.get(`${harness.adminUrl}/agents`);
    const names = ((await res.json()) as { name: string }[]).map((a) => a.name);
    expect(names.sort()).toEqual(
      Object.values(AGENTS)
        .map((a) => a.name)
        .sort(),
    );
  });
});
