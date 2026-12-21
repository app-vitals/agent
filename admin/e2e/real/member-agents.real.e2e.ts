/**
 * admin/e2e/real/member-agents.real.e2e.ts
 *
 * Real-service e2e, self-serve OFF (matches production): what a member
 * (member1, an AgentMember of Alpha only) sees and what is refused on the
 * Agents pages, Settings, Account pages and agent creation. Checks direct URLs
 * and requests, not only navigation, and that each refusal changed nothing
 * (verified as the platform admin afterwards). Also what the member may now do
 * on their own agent: edit an env var and pick the image (UI and API), with no
 * Danger Zone, and the same controls refused on an agent they are not on.
 */

import { expect, test } from "@playwright/test";
import { expectRetiredUrlsRedirect, expectSixTabs } from "./agent-tabs.ts";
import { AGENTS, EMAILS, IMAGES } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

const harness = new RealHarness({
  selfServe: false,
  adminPort: 3514,
  chatPort: 3515,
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

test.describe("member, self-serve off: agents", () => {
  test("Agents list shows only the member's agents", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    await page.goto(`${harness.adminUrl}/admin/agents`);
    await expect(page.getByText(AGENTS.alpha.name).first()).toBeVisible();
    await expect(page.getByText(AGENTS.beta.name)).toHaveCount(0);
    await expect(page.getByText(AGENTS.gamma.name)).toHaveCount(0);
    // No create entry point for a member.
    await expect(page.locator('a[href="/admin/agents/new"]')).toHaveCount(0);
  });

  test("JSON agent list is scoped to the member's agents", async ({
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    const res = await context.request.get(`${harness.adminUrl}/agents`);
    expect(res.status()).toBe(200);
    const ids = ((await res.json()) as { id: string }[]).map((a) => a.id);
    expect(ids).toEqual([AGENTS.alpha.id]);
  });

  test("member opens their own agent page and JSON record", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    const res = await page.goto(
      `${harness.adminUrl}/admin/agents/${AGENTS.alpha.id}`,
    );
    expect(res?.status()).toBe(200);
    await expect(page.getByText(AGENTS.alpha.name).first()).toBeVisible();
    const json = await context.request.get(
      `${harness.adminUrl}/agents/${AGENTS.alpha.id}`,
    );
    expect(json.status()).toBe(200);
  });

  for (const other of [AGENTS.beta, AGENTS.gamma]) {
    test(`direct URLs and requests for ${other.name} are refused`, async ({
      page,
      context,
    }) => {
      await harness.signIn(context, EMAILS.member1);
      const base = harness.adminUrl;

      // Direct page URLs (and sub-pages).
      for (const path of [
        `/admin/agents/${other.id}`,
        `/admin/agents/${other.id}/setup`,
      ]) {
        const res = await page.goto(`${base}${path}`);
        expect(REFUSED, path).toContain(res?.status());
        await expect(page.getByText(other.name)).toHaveCount(0);
      }

      // Direct JSON reads.
      for (const path of [
        `/agents/${other.id}`,
        `/agents/${other.id}/envs`,
        `/agents/${other.id}/crons`,
        `/agents/${other.id}/tokens`,
      ]) {
        const res = await context.request.get(`${base}${path}`);
        expect(REFUSED, `GET ${path}`).toContain(res.status());
        expect(await res.text()).not.toContain(other.name);
      }

      // Writes: JSON API.
      const writes: [string, string, unknown?][] = [
        ["PATCH", `/agents/${other.id}`, { repos: ["evil-org/pwn"] }],
        ["POST", `/agents/${other.id}/repos`, { repos: ["evil-org/pwn"] }],
        ["DELETE", `/agents/${other.id}`],
      ];
      for (const [method, path, data] of writes) {
        const res = await context.request.fetch(`${base}${path}`, {
          method,
          ...(data ? { data } : {}),
        });
        expect(REFUSED, `${method} ${path}`).toContain(res.status());
      }

      // Writes: UI form posts (no redirects followed, so a 302 is visible).
      for (const path of [
        `/admin/agents/${other.id}/settings`,
        `/admin/agents/${other.id}/members`,
        `/admin/agents/${other.id}/envs`,
        `/admin/agents/${other.id}/delete`,
      ]) {
        const res = await context.request.post(`${base}${path}`, {
          form: { email: "member1@e2e.test", key: "K", value: "V" },
          maxRedirects: 0,
        });
        expect(REFUSED, `POST ${path}`).toContain(res.status());
      }
    });
  }

  test("nothing was changed by the refused requests", async ({ context }) => {
    await harness.signIn(context, EMAILS.admin);
    const res = await context.request.get(`${harness.adminUrl}/agents`);
    const agents = (await res.json()) as { id: string }[];
    expect(agents.map((a) => a.id).sort()).toEqual(
      Object.values(AGENTS)
        .map((a) => a.id)
        .sort(),
    );
    for (const seeded of Object.values(AGENTS)) {
      const detail = await context.request.get(
        `${harness.adminUrl}/agents/${seeded.id}`,
      );
      const row = (await detail.json()) as {
        name: string;
        repos: string[];
        accountId: string;
      };
      expect(row.name).toBe(seeded.name);
      expect(row.repos).toEqual([...seeded.repos]);
      expect(row.accountId).toBe(seeded.accountId);
    }
  });
});

test.describe("member, self-serve off: settings and account", () => {
  test("only Preferences is available: no admin-only nav and refused URLs", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    const base = harness.adminUrl;

    // /admin/settings lands a member on Preferences, the only item every role
    // has, so the sidebar lists that one entry and nothing admin- or owner-only.
    const landing = await page.goto(`${base}/admin/settings`);
    expect(landing?.status()).toBe(200);
    await expect(page.locator("nav.settings-sidebar a")).toHaveCount(1);
    await expect(
      page.locator(
        'nav.settings-sidebar a[href^="/admin/settings/preferences"]',
      ),
    ).toHaveCount(1);

    // A page the member can reach links to none of the admin-only or
    // owner-only items.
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

    // Admin-only (GitHub Enterprise, All accounts) and owner-only (Templates,
    // Slack config token) items, plus the Account page: refused on GET.
    const paths = [
      "/admin/settings/github-enterprise",
      "/admin/settings/templates",
      "/admin/settings/slack-config-token",
      "/admin/accounts",
      `/admin/accounts/${AGENTS.alpha.accountId}`,
      "/admin/account",
    ];
    for (const path of paths) {
      const res = await page.goto(`${base}${path}`);
      expect(REFUSED, path).toContain(res?.status());
      await expect(page.locator("nav.settings-sidebar")).toHaveCount(0);
      await expect(page.getByText("Account One")).toHaveCount(0);
      await expect(page.getByText("Account Two")).toHaveCount(0);
    }

    // ...and on writes.
    for (const path of [
      "/admin/settings/github-enterprise/apps/installer",
      "/admin/settings/templates/items",
      "/admin/settings/slack-config-token/save",
      `/admin/accounts/${AGENTS.alpha.accountId}`,
      "/admin/account/name",
    ]) {
      const res = await context.request.post(`${base}${path}`, {
        form: { name: "pwned", token: "xoxe-1-pwn" },
        maxRedirects: 0,
      });
      expect(REFUSED, `POST ${path}`).toContain(res.status());
    }
  });

  test("account JSON APIs are unavailable to a member", async ({ context }) => {
    await harness.signIn(context, EMAILS.member1);
    const base = harness.adminUrl;
    for (const path of ["/accounts", `/accounts/${AGENTS.alpha.accountId}`]) {
      const res = await context.request.get(`${base}${path}`);
      expect(REFUSED, path).toContain(res.status());
      expect(await res.text()).not.toContain("Account One");
    }
    const tpl = await context.request.get(`${base}/templates`);
    expect(REFUSED).toContain(tpl.status());
  });
});

test.describe("member, self-serve off: agent creation", () => {
  test("UI: no entry point, the form and its post are refused", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    const base = harness.adminUrl;
    const form = await page.goto(`${base}/admin/agents/new`);
    expect(form?.status()).toBe(403);
    const post = await context.request.post(`${base}/admin/agents`, {
      form: { name: "Hax Agent", type: "specialist", repos: "evil-org/pwn" },
      maxRedirects: 0,
    });
    expect(REFUSED).toContain(post.status());
  });

  test("JSON API: creating an agent is refused", async ({ context }) => {
    await harness.signIn(context, EMAILS.member1);
    const res = await context.request.post(`${harness.adminUrl}/agents`, {
      data: { name: "Hax Agent Two", specialty: "specialist" },
    });
    expect(REFUSED).toContain(res.status());
  });

  test("no agent was created", async ({ page, context }) => {
    await harness.signIn(context, EMAILS.admin);
    const res = await context.request.get(`${harness.adminUrl}/agents`);
    const names = ((await res.json()) as { name: string }[]).map((a) => a.name);
    expect(names.sort()).toEqual(
      Object.values(AGENTS)
        .map((a) => a.name)
        .sort(),
    );
    await page.goto(`${harness.adminUrl}/admin/agents`);
    await expect(page.getByText("Hax Agent")).toHaveCount(0);
  });
});

test.describe("member, self-serve off: configures their own agent", () => {
  const alpha = AGENTS.alpha;
  const beta = AGENTS.beta;

  test("edits an env var in the console and sees it listed", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    const base = harness.adminUrl;
    await page.goto(`${base}/admin/agents/${alpha.id}/environment`);
    const card = page.locator("#env-vars");
    await expect(card).toBeVisible();
    await card.locator('input[name="key"][type="text"]').fill("MEMBER_UI_KEY");
    await card.locator('input[name="value"]').fill("member-ui-value");
    await card.getByRole("button", { name: "Add" }).click();
    await expect(page.locator("#env-vars")).toContainText("MEMBER_UI_KEY");

    const list = await context.request.get(`${base}/agents/${alpha.id}/envs`);
    expect(list.status()).toBe(200);
    expect(await list.text()).toContain("MEMBER_UI_KEY");
  });

  test("navigates all six tabs and the retired URLs land on their replacements", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    // A member manages their own agent: same cards as before the regroup,
    // plus Members, but no Danger Zone.
    await expectSixTabs(page, harness.adminUrl, alpha.id, {
      "Access & identity": ["Members"],
    });
    await expectRetiredUrlsRedirect(page, harness.adminUrl, alpha.id);
    await expect(page.locator("#agent-image-card")).toHaveCount(0);
    await page.goto(`${harness.adminUrl}/admin/agents/${alpha.id}/environment`);
    await expect(page.locator("#agent-image-card")).toBeVisible();
  });

  test("picks the agent image in the console and through the API", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    const base = harness.adminUrl;
    await page.goto(`${base}/admin/agents/${alpha.id}/environment`);
    const card = page.locator("#agent-image-card");
    await expect(card).toBeVisible();
    await card.locator("select#agent-image").selectOption(IMAGES.own.id);
    await card.getByRole("button", { name: "Save image" }).click();
    await expect(page.getByText("Agent image saved.")).toBeVisible();

    const read = async () =>
      (await (await context.request.get(`${base}/agents/${alpha.id}`)).json())
        .imageId as string | null;
    expect(await read()).toBe(IMAGES.own.id);

    // The member lists the account's images, never another account's.
    const images = await context.request.get(
      `${base}/agents/${alpha.id}/images`,
    );
    expect(images.status()).toBe(200);
    const ids = ((await images.json()) as { images: { id: string }[] }).images;
    expect(ids.map((i) => i.id)).toEqual([IMAGES.own.id]);

    // API: another account's image is rejected, clearing works.
    const foreign = await context.request.patch(`${base}/agents/${alpha.id}`, {
      data: { imageId: IMAGES.foreign.id },
    });
    expect(foreign.status()).toBe(422);
    expect(await read()).toBe(IMAGES.own.id);
    const clear = await context.request.patch(`${base}/agents/${alpha.id}`, {
      data: { imageId: null },
    });
    expect(clear.status()).toBe(200);
    expect(await read()).toBeNull();
  });

  test("no Danger Zone, and deleting the agent is refused", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    const base = harness.adminUrl;
    for (const path of ["", "/environment", "/access"]) {
      const res = await page.goto(`${base}/admin/agents/${alpha.id}${path}`);
      expect(res?.status(), path).toBe(200);
      await expect(page.getByText("Danger Zone")).toHaveCount(0);
      await expect(
        page.locator(`form[action="/admin/agents/${alpha.id}/delete"]`),
      ).toHaveCount(0);
    }
    const ui = await context.request.post(
      `${base}/admin/agents/${alpha.id}/delete`,
      { form: {}, maxRedirects: 0 },
    );
    expect(ui.status()).toBe(403);
    const api = await context.request.delete(`${base}/agents/${alpha.id}`);
    expect(api.status()).toBe(403);
    const still = await context.request.get(`${base}/agents/${alpha.id}`);
    expect(still.status()).toBe(200);
  });

  test("platform-admin-only fields stay rejected", async ({ context }) => {
    await harness.signIn(context, EMAILS.member1);
    const res = await context.request.patch(
      `${harness.adminUrl}/agents/${alpha.id}`,
      { data: { githubUsername: "someone" } },
    );
    expect(res.status()).toBe(403);
  });

  test("an agent the member is not on has no configure controls", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    const base = harness.adminUrl;
    const res = await page.goto(`${base}/admin/agents/${beta.id}/environment`);
    expect(REFUSED).toContain(res?.status());
    await expect(page.locator("#env-vars")).toHaveCount(0);
    await expect(page.locator("#agent-image-card")).toHaveCount(0);

    for (const [method, path, data] of [
      ["GET", `/agents/${beta.id}/images`],
      ["PATCH", `/agents/${beta.id}`, { imageId: IMAGES.own.id }],
      ["POST", `/agents/${beta.id}/envs`, { key: "MEMBER_KEY", value: "V" }],
    ] as [string, string, unknown?][]) {
      const r = await context.request.fetch(`${base}${path}`, {
        method,
        ...(data ? { data } : {}),
      });
      expect(REFUSED, `${method} ${path}`).toContain(r.status());
    }
    const image = await context.request.post(
      `${base}/admin/agents/${beta.id}/image`,
      { form: { imageId: IMAGES.own.id }, maxRedirects: 0 },
    );
    expect(REFUSED).toContain(image.status());
  });

  test("the other agent was not changed", async ({ context }) => {
    await harness.signIn(context, EMAILS.admin);
    const base = harness.adminUrl;
    const row = (await (
      await context.request.get(`${base}/agents/${beta.id}`)
    ).json()) as { imageId: string | null };
    expect(row.imageId).toBeNull();
    const envs = await context.request.get(`${base}/agents/${beta.id}/envs`);
    expect(await envs.text()).not.toContain("MEMBER_KEY");
  });
});
