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
 *
 * The owner also uses the account settings pages: registers a registry and an
 * image, adds an allowed service (the registry client is answered by
 * fake-registry.preload.ts, so no network), saves a GitHub Enterprise app and
 * reads only their own account's audit events. Platform-only pages stay shut.
 */

import { generateKeyPairSync } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectRetiredUrlsRedirect, expectSixTabs } from "./agent-tabs.ts";
import {
  ACCOUNTS,
  AGENTS,
  AUDIT_EVENTS,
  EMAILS,
  FAKE_DIGEST,
  IMAGES,
  THREADS,
} from "./constants.ts";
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

      test("owner navigates all six tabs on an agent they are not a member of", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        await expectSixTabs(page, harness.adminUrl, AGENTS.beta.id);
        await page.goto(
          `${harness.adminUrl}/admin/agents/${AGENTS.beta.id}/connections`,
        );
        await expect(page.getByText("Platform-managed routes")).toHaveCount(0);
        await page.goto(`${harness.adminUrl}/admin/agents/${AGENTS.beta.id}`);
        await expect(page.getByText("Danger Zone").first()).toBeVisible();
        await expectRetiredUrlsRedirect(page, harness.adminUrl, AGENTS.beta.id);
      });

      test("owner sees the owner email row but not the platform identity rows or platform routes", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const res = await page.goto(
          `${harness.adminUrl}/admin/agents/${AGENTS.alpha.id}`,
        );
        expect(res?.status()).toBe(200);
        await expect(page.getByText("Owner email")).toBeVisible();
        for (const label of [
          "Anthropic identity name",
          "Service account ID",
          "Federation rule ID",
        ]) {
          await expect(page.getByText(label)).toHaveCount(0);
        }
        await page.goto(
          `${harness.adminUrl}/admin/agents/${AGENTS.alpha.id}/connections`,
        );
        await expect(page.getByText("Platform-managed routes")).toHaveCount(0);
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
        // Account settings the owner now manages are offered.
        for (const href of [
          "/admin/settings/registries",
          "/admin/settings/images",
          "/admin/settings/allowed-services",
          "/admin/audit-events",
        ]) {
          await expect(nav.locator(`a[href^="${href}"]`), href).toHaveCount(1);
        }
        // Platform-only items are not offered.
        for (const href of ["/admin/accounts"]) {
          await expect(nav.locator(`a[href^="${href}"]`)).toHaveCount(0);
        }
        // The owner's Account page shows their own account only.
        await page.goto(`${base}/admin/account`);
        await expect(page.getByText(EMAILS.member1).first()).toBeVisible();
        await expect(page.getByText(EMAILS.owner2)).toHaveCount(0);
      });

      test("owner registers a registry and an image", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        await page.goto(`${base}/admin/settings/registries`);
        await page.fill("#reg-name", "owner-hub");
        await page.fill("#reg-host", "docker.io");
        await page.getByRole("button", { name: "Add registry" }).click();
        await expect(page.locator("tr[data-registry-id]")).toContainText([
          "owner-hub",
        ]);

        await page.goto(`${base}/admin/settings/images`);
        await page
          .locator("#img-registry")
          .selectOption({ label: "owner-hub (docker.io)" });
        await page.fill("#img-repo", "owner-team/agent");
        await page.fill("#img-tag", "3.1.4");
        await page.getByRole("button", { name: "Add image" }).click();
        await expect(page.locator("tr[data-image-id]")).toContainText([
          "owner-team/agent",
        ]);

        // Read back as the platform admin (the owner's own session reaches
        // these pages, which call the API in-process).
        await harness.signIn(context, EMAILS.admin);
        const res = await context.request.get(
          `${base}/accounts/${ACCOUNTS.one.id}/images`,
        );
        expect(res.status(), await res.text()).toBe(200);
        const { images } = (await res.json()) as {
          images: { repository: string; digest: string | null }[];
        };
        expect(
          images.find((i) => i.repository === "owner-team/agent")?.digest,
        ).toBe(FAKE_DIGEST);
        // Nothing was written to the other account.
        const other = await context.request.get(
          `${base}/accounts/${ACCOUNTS.two.id}/images`,
        );
        expect(
          (
            (await other.json()) as { images: { repository: string }[] }
          ).images.map((i) => i.repository),
        ).not.toContain("owner-team/agent");
      });

      test("owner adds an allowed service", async ({ page, context }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        await page.goto(`${base}/admin/settings/allowed-services`);
        await page.fill('input[name="ref"]', "postgres:16");
        await page.getByRole("button", { name: "Look up digest" }).click();
        await expect(page.locator("#allowed-service-preview")).toHaveAttribute(
          "data-digest",
          FAKE_DIGEST,
        );
        await page.getByRole("button", { name: "Approve this image" }).click();
        await expect(page.locator("#allowed-services-table")).toContainText(
          "postgres",
        );
        await harness.signIn(context, EMAILS.admin);
        const res = await context.request.get(
          `${base}/accounts/${ACCOUNTS.one.id}/allowed-services`,
        );
        const body = (await res.json()) as {
          entries: { repository: string; digest: string }[];
        };
        expect(
          body.entries.map((e) => [e.repository, e.digest]),
        ).toContainEqual(["postgres", FAKE_DIGEST]);
      });

      test("owner configures a GitHub Enterprise app", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        const { privateKey } = generateKeyPairSync("rsa", {
          modulusLength: 2048,
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
          publicKeyEncoding: { type: "spki", format: "pem" },
        });
        await page.goto(`${base}/admin/settings/github-enterprise`);
        const form = page.locator("form[action$='/apps/installer']");
        await form.locator('input[name="appId"]').fill("424242");
        await form.locator('input[name="slug"]').fill("owner-installer");
        await form.locator('input[name="enterpriseSlug"]').fill("owner-ent");
        await form.locator('textarea[name="privateKey"]').fill(privateKey);
        await form.getByRole("button", { name: "Save credentials" }).click();
        await expect(page.getByText("owner-installer").first()).toBeVisible();

        const status = await context.request.get(
          `${base}/github-enterprise/apps?accountId=${ACCOUNTS.one.id}`,
        );
        expect(status.status()).toBe(200);
        const text = await status.text();
        expect(text).toContain("owner-installer");
        // The key is write-only.
        expect(text).not.toContain("PRIVATE KEY");
        expect(await page.content()).not.toContain("PRIVATE KEY");

        // The other account's apps are out of reach.
        const foreign = await context.request.get(
          `${base}/github-enterprise/apps?accountId=${ACCOUNTS.two.id}`,
        );
        expect(REFUSED).toContain(foreign.status());
      });

      test("owner sees only their own account's audit events", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        await page.goto(`${base}/admin/audit-events`);
        await expect(page.getByText(AUDIT_EVENTS.own.action)).toBeVisible();
        await expect(page.getByText(AUDIT_EVENTS.other.action)).toHaveCount(0);

        // Naming the other account does not widen the view.
        for (const query of [
          `accountId=${ACCOUNTS.two.id}`,
          `account=${ACCOUNTS.two.id}`,
        ]) {
          const res = await page.goto(`${base}/admin/audit-events?${query}`);
          if (res?.status() === 200) {
            await expect(page.getByText(AUDIT_EVENTS.other.action)).toHaveCount(
              0,
            );
          } else {
            expect(REFUSED).toContain(res?.status());
          }
        }
        const api = await context.request.get(
          `${base}/audit-events?accountId=${ACCOUNTS.two.id}`,
        );
        expect(api.status()).toBe(200);
        const { events: rows } = (await api.json()) as {
          events: { action: string; accountId: string | null }[];
        };
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((e) => e.accountId === ACCOUNTS.one.id)).toBe(true);
        expect(rows.map((e) => e.action)).not.toContain(
          AUDIT_EVENTS.other.action,
        );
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
        await page.goto(`${base}/admin/agents/${beta.id}/environment`);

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
