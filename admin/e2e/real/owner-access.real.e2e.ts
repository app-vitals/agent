/**
 * admin/e2e/real/owner-access.real.e2e.ts
 *
 * Real-service e2e, self-serve OFF and ON (the setting must not change it):
 * an account owner (owner1, Account One) sees and manages everything in their
 * account, including agents they are not an AgentMember of, and nothing in the
 * other account. Direct URLs and requests
 * for Account Two's agents, its chat and the admin-only pages are refused, and
 * each refusal is shown to have changed nothing. The owner also still
 * configures any agent in their account (env var, image), creates agents within
 * the account quota, and is still refused the platform-admin-only fields.
 */

import { expect, test } from "@playwright/test";
import { AGENTS, EMAILS, IMAGES, THREADS } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

test.describe.configure({ mode: "serial" });

const REFUSED = [403, 404];

/** The self-serve setting must not change any of this. */
const MODES = [
  { selfServe: false, adminPort: 3526, chatPort: 3527 },
  { selfServe: true, adminPort: 3520, chatPort: 3521 },
];

for (const mode of MODES) {
  test.describe(`self-serve ${mode.selfServe ? "on" : "off"}`, () => {
    test.describe.configure({ mode: "serial" });
    const harness = new RealHarness(mode);

    test.beforeAll(async () => {
      test.setTimeout(240_000);
      await harness.start();
    });
    test.afterAll(async () => {
      await harness.stop();
    });

    test.describe("owner", () => {
      test("Agents list shows every agent in their account and none of the other", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        await page.goto(`${harness.adminUrl}/admin/agents`);
        await expect(page.getByText(AGENTS.alpha.name).first()).toBeVisible();
        // Beta: same account, owner1 is not an AgentMember of it.
        await expect(page.getByText(AGENTS.beta.name).first()).toBeVisible();
        await expect(page.getByText(AGENTS.gamma.name)).toHaveCount(0);

        const res = await context.request.get(`${harness.adminUrl}/agents`);
        const ids = ((await res.json()) as { id: string }[]).map((a) => a.id);
        expect(ids.sort()).toEqual([AGENTS.alpha.id, AGENTS.beta.id].sort());
      });

      test("owner opens an agent they are not an AgentMember of", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const res = await page.goto(
          `${harness.adminUrl}/admin/agents/${AGENTS.beta.id}`,
        );
        expect(res?.status()).toBe(200);
        await expect(page.getByText(AGENTS.beta.name).first()).toBeVisible();
        const json = await context.request.get(
          `${harness.adminUrl}/agents/${AGENTS.beta.id}`,
        );
        expect(json.status()).toBe(200);
      });

      test("owner Settings, Templates, GitHub Enterprise and Account pages open; admin-only items do not", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        for (const path of [
          "/admin/settings",
          "/admin/settings/templates",
          "/admin/settings/github-enterprise",
          "/admin/account",
        ]) {
          const res = await page.goto(`${base}${path}`);
          expect(res?.status(), path).toBe(200);
          await expect(page.locator("nav.settings-sidebar")).toBeVisible();
        }
        const nav = page.locator("nav.settings-sidebar");
        await expect(nav.locator('a[href^="/admin/account"]')).toHaveCount(1);
        await expect(
          nav.locator('a[href^="/admin/settings/templates"]'),
        ).toHaveCount(1);
        await expect(
          nav.locator('a[href^="/admin/settings/github-enterprise"]'),
        ).toHaveCount(1);
        // Admin-only items are not offered.
        for (const href of ["/admin/accounts"]) {
          await expect(nav.locator(`a[href^="${href}"]`)).toHaveCount(0);
        }
        // The owner's Account page shows their own account only.
        await page.goto(`${base}/admin/account`);
        await expect(page.getByText(EMAILS.member1).first()).toBeVisible();
        await expect(page.getByText(EMAILS.owner2)).toHaveCount(0);
      });

      test("owner can open the agent creation form", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const form = await page.goto(`${harness.adminUrl}/admin/agents/new`);
        expect(form?.status()).toBe(200);
        await expect(page.locator("form").first()).toBeVisible();
      });

      test("direct URLs and requests for the other account's agent are refused", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        const other = AGENTS.gamma;

        for (const path of [
          `/admin/agents/${other.id}`,
          `/admin/agents/${other.id}/setup`,
        ]) {
          const res = await page.goto(`${base}${path}`);
          expect(REFUSED, path).toContain(res?.status());
          await expect(page.getByText(other.name)).toHaveCount(0);
        }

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

        for (const path of [
          `/admin/agents/${other.id}/settings`,
          `/admin/agents/${other.id}/members`,
          `/admin/agents/${other.id}/envs`,
          `/admin/agents/${other.id}/delete`,
        ]) {
          const res = await context.request.post(`${base}${path}`, {
            form: { email: "owner1@e2e.test", key: "K", value: "V" },
            maxRedirects: 0,
          });
          expect(REFUSED, `POST ${path}`).toContain(res.status());
        }
      });

      test("the other account's chat is refused", async ({ page, context }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        const other = AGENTS.gamma;
        const seeded = THREADS.gamma;
        const threadId = await harness.threadIdByTitle(seeded.title);

        const picked = await page.goto(
          `${base}/admin/chat?agentId=${other.id}`,
        );
        expect(REFUSED).toContain(picked?.status());
        await expect(page.getByText(seeded.title)).toHaveCount(0);

        const read = await page.goto(
          `${base}/admin/chat/${other.id}/threads/${threadId}`,
        );
        expect(REFUSED).toContain(read?.status());
        await expect(page.getByText(seeded.message)).toHaveCount(0);

        const before = await harness.chatThreads();
        for (const path of [
          `/admin/chat/${other.id}/threads`,
          `/admin/chat/${other.id}/threads/${threadId}/messages`,
          `/admin/chat/${other.id}/threads/${threadId}/delete`,
        ]) {
          const res = await context.request.post(`${base}${path}`, {
            form: { title: "pwn thread", body: "pwn message" },
            maxRedirects: 0,
          });
          expect(REFUSED, `POST ${path}`).toContain(res.status());
        }
        const after = await harness.chatThreads();
        expect(after.map((t) => [t.id, t.title]).sort()).toEqual(
          before.map((t) => [t.id, t.title]).sort(),
        );
        expect(
          (await harness.chatMessages(threadId)).map((m) => m.body),
        ).toEqual([seeded.message]);
      });

      test("admin-only pages are refused", async ({ page, context }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        for (const path of [
          "/admin/accounts",
          `/admin/accounts/${AGENTS.gamma.accountId}`,
        ]) {
          const res = await page.goto(`${base}${path}`);
          expect(REFUSED, path).toContain(res?.status());
          await expect(page.getByText("Account Two")).toHaveCount(0);
        }
        for (const path of [
          "/accounts",
          `/accounts/${AGENTS.gamma.accountId}`,
        ]) {
          const res = await context.request.get(`${base}${path}`);
          expect(REFUSED, `GET ${path}`).toContain(res.status());
          expect(await res.text()).not.toContain("Account Two");
        }
        const post = await context.request.post(
          `${base}/admin/accounts/${AGENTS.gamma.accountId}`,
          { form: { name: "pwned" }, maxRedirects: 0 },
        );
        expect(REFUSED).toContain(post.status());
      });

      test("owner configures an agent they are not a member of", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        const beta = AGENTS.beta;
        await page.goto(`${base}/admin/agents/${beta.id}/configuration`);

        const env = page.locator("#env-vars");
        await expect(env).toBeVisible();
        await env
          .locator('input[name="key"][type="text"]')
          .fill("OWNER_UI_KEY");
        await env.locator('input[name="value"]').fill("owner-ui-value");
        await env.getByRole("button", { name: "Add" }).click();
        await expect(page.locator("#env-vars")).toContainText("OWNER_UI_KEY");

        const card = page.locator("#agent-image-card");
        await expect(card).toBeVisible();
        await card.locator("select#agent-image").selectOption(IMAGES.own.id);
        await card.getByRole("button", { name: "Save image" }).click();
        await expect(page.getByText("Agent image saved.")).toBeVisible();

        const read = await context.request.get(`${base}/agents/${beta.id}`);
        expect(((await read.json()) as { imageId: string }).imageId).toBe(
          IMAGES.own.id,
        );
        const foreign = await context.request.patch(
          `${base}/agents/${beta.id}`,
          { data: { imageId: IMAGES.foreign.id } },
        );
        expect(foreign.status()).toBe(422);
        const clear = await context.request.patch(`${base}/agents/${beta.id}`, {
          data: { imageId: null },
        });
        expect(clear.status()).toBe(200);
      });

      test("platform-admin-only fields are still rejected", async ({
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        for (const data of [
          { githubUsername: "someone" },
          { accountId: AGENTS.gamma.accountId },
          { specialty: "specialist" },
        ]) {
          const res = await context.request.patch(
            `${base}/agents/${AGENTS.alpha.id}`,
            { data },
          );
          expect(res.status(), JSON.stringify(data)).toBe(403);
        }
        const row = (await (
          await context.request.get(`${base}/agents/${AGENTS.alpha.id}`)
        ).json()) as { accountId: string };
        expect(row.accountId).toBe(AGENTS.alpha.accountId);
      });

      test("owner creates an agent within the account quota", async ({
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        const name = "Owner Created Agent";
        const created = await context.request.post(`${base}/admin/agents`, {
          form: { name, repos: "e2e-org/owner-created" },
          maxRedirects: 0,
        });
        expect(created.status()).toBe(302);
        expect(created.headers().location).not.toContain("error=");
        const list = (await (
          await context.request.get(`${base}/agents`)
        ).json()) as {
          id: string;
          name: string;
          accountId: string;
        }[];
        const row = list.find((a) => a.name === name);
        expect(row?.accountId).toBe(AGENTS.alpha.accountId);

        // Clean up so the account is back to its seeded agents.
        const del = await context.request.delete(`${base}/agents/${row?.id}`);
        expect(del.status()).toBe(200);
      });

      test("nothing in the other account was changed", async ({ context }) => {
        await harness.signIn(context, EMAILS.admin);
        const res = await context.request.get(
          `${harness.adminUrl}/agents/${AGENTS.gamma.id}`,
        );
        const row = (await res.json()) as {
          name: string;
          repos: string[];
          accountId: string;
        };
        expect(row.name).toBe(AGENTS.gamma.name);
        expect(row.repos).toEqual([...AGENTS.gamma.repos]);
        expect(row.accountId).toBe(AGENTS.gamma.accountId);
      });
    });
  });
}
