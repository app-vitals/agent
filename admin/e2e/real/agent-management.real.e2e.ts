/**
 * admin/e2e/real/agent-management.real.e2e.ts
 *
 * Real-service e2e, self-serve OFF and ON (the setting must not change it):
 * who may MANAGE an agent (settings, members, credentials, tools, crons,
 * tokens, delete). Only platform admins and the owner of the agent's own
 * account may administer it (delete). A member of the agent may configure it
 * through the JSON API and the console, but not delete it (no Danger Zone);
 * an owner of another account is refused entirely.
 *
 * An owner also still creates agents within the account quota and deletes
 * them (Danger Zone and API).
 *
 * Subject agent: Alpha (Account One). member1 is an AgentMember of it, owner1
 * owns Account One, owner2 owns Account Two.
 */

import { expect, test } from "@playwright/test";
import { expectRetiredUrlsRedirect, expectSixTabs } from "./agent-tabs.ts";
import { AGENTS, EMAILS } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

test.describe.configure({ mode: "serial" });

const alpha = AGENTS.alpha;
const REFUSED = [403, 404];

/** JSON management routes: [method, path, body]. */
const jsonWrites: [string, string, unknown?][] = [
  ["PATCH", `/agents/${alpha.id}`, { cleanupAfterDays: 20 }],
  ["POST", `/agents/${alpha.id}/repos`, { repos: ["evil-org/pwn"] }],
  ["POST", `/agents/${alpha.id}/envs`, { key: "K", value: "V" }],
  ["POST", `/agents/${alpha.id}/tokens`, { label: "pwn" }],
  ["POST", `/agents/${alpha.id}/tools`, { name: "pwn" }],
  ["POST", `/agents/${alpha.id}/chat-credentials`, { label: "pwn" }],
  ["DELETE", `/agents/${alpha.id}`],
];

/** UI management form posts. */
const uiWrites = [
  "settings",
  "members",
  "members/delete",
  "envs",
  "envs/delete",
  "crons",
  "tools",
  "tokens",
  "plugins",
  "marketplaces",
  "connect-slack",
  "delete",
].map((p) => `/admin/agents/${alpha.id}/${p}`);

/** The self-serve setting must not change any of this. */
const MODES = [
  { selfServe: false, adminPort: 3528, chatPort: 3529 },
  { selfServe: true, adminPort: 3524, chatPort: 3525 },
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

    test.describe("member of the agent: configures via API and console, cannot delete", () => {
      test("management controls are shown; the Danger Zone is not", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.member1);
        const base = harness.adminUrl;
        const res = await page.goto(`${base}/admin/agents/${alpha.id}`);
        expect(res?.status()).toBe(200);
        await expect(page.getByText(alpha.name).first()).toBeVisible();
        await expect(page.getByText("Danger Zone")).toHaveCount(0);
        await expect(page.locator(`form[action$="/delete"]`)).toHaveCount(0);

        const access = await page.goto(
          `${base}/admin/agents/${alpha.id}/access`,
        );
        expect(access?.status()).toBe(200);
        await expect(
          page.locator(`form[action="/admin/agents/${alpha.id}/members"]`),
        ).not.toHaveCount(0);
        await expect(
          page.locator(`form[action="/admin/agents/${alpha.id}/tokens"]`),
        ).not.toHaveCount(0);

        for (const path of [
          `/agents/${alpha.id}`,
          `/agents/${alpha.id}/envs`,
        ]) {
          expect((await context.request.get(`${base}${path}`)).status()).toBe(
            200,
          );
        }
        const chat = await page.goto(`${base}/admin/chat?agentId=${alpha.id}`);
        expect(chat?.status()).toBe(200);
      });

      test("JSON settings routes work, UI management actions are allowed, delete is 403", async ({
        context,
      }) => {
        await harness.signIn(context, EMAILS.member1);
        const base = harness.adminUrl;
        const env = await context.request.post(
          `${base}/agents/${alpha.id}/envs`,
          { data: { key: "MEMBER_KEY", value: "V" } },
        );
        expect(env.status()).toBe(201);
        const del = await context.request.delete(`${base}/agents/${alpha.id}`);
        expect(del.status()).toBe(403);
        const deleteRoute = `/admin/agents/${alpha.id}/delete`;
        const delRes = await context.request.post(`${base}${deleteRoute}`, {
          form: {},
          maxRedirects: 0,
        });
        expect(delRes.status(), `POST ${deleteRoute}`).toBe(403);
        for (const path of uiWrites.filter(
          (p) => p !== deleteRoute && !p.endsWith("/connect-slack"),
        )) {
          const res = await context.request.post(`${base}${path}`, {
            form: { email: "n@example.com", key: "K", value: "V" },
            maxRedirects: 0,
          });
          expect(res.status(), `POST ${path}`).not.toBe(403);
        }
        const setup = await context.request.get(
          `${base}/admin/agents/${alpha.id}/setup`,
        );
        expect(setup.status()).not.toBe(403);
      });
    });

    test.describe("owner of another account: refused entirely", () => {
      test("pages, reads and every management action are refused", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner2);
        const base = harness.adminUrl;
        const res = await page.goto(`${base}/admin/agents/${alpha.id}`);
        expect(REFUSED).toContain(res?.status());
        await expect(page.getByText(alpha.name)).toHaveCount(0);
        const read = await context.request.get(`${base}/agents/${alpha.id}`);
        expect(REFUSED).toContain(read.status());
        for (const [method, path, data] of jsonWrites) {
          const w = await context.request.fetch(`${base}${path}`, {
            method,
            ...(data ? { data } : {}),
          });
          expect(REFUSED, `${method} ${path}`).toContain(w.status());
        }
        for (const path of uiWrites) {
          const w = await context.request.post(`${base}${path}`, {
            form: { email: "n@example.com", key: "K", value: "V" },
            maxRedirects: 0,
          });
          expect(REFUSED, `POST ${path}`).toContain(w.status());
        }
      });
    });

    test.describe("nothing changed by refused requests", () => {
      test("agent record is untouched", async ({ context }) => {
        await harness.signIn(context, EMAILS.admin);
        const res = await context.request.get(
          `${harness.adminUrl}/agents/${alpha.id}`,
        );
        expect(res.status()).toBe(200);
        const row = (await res.json()) as {
          name: string;
          repos: string[];
          cleanupAfterDays: number | null;
        };
        expect(row.name).toBe(alpha.name);
        expect(row.repos).toEqual([...alpha.repos]);
        expect(row.cleanupAfterDays).not.toBe(20);
      });
    });

    test.describe("owner of the agent's account: creates and deletes agents", () => {
      const createdNames = ["Owner Delete Agent One", "Owner Delete Agent Two"];

      const createAgent = async (
        context: import("@playwright/test").BrowserContext,
        name: string,
      ): Promise<string> => {
        const base = harness.adminUrl;
        const res = await context.request.post(`${base}/admin/agents`, {
          form: { name, repos: "e2e-org/owner-delete" },
          maxRedirects: 0,
        });
        expect(res.status()).toBe(302);
        const list = (await (
          await context.request.get(`${base}/agents`)
        ).json()) as {
          id: string;
          name: string;
        }[];
        const id = list.find((a) => a.name === name)?.id;
        expect(id, name).toBeTruthy();
        return id as string;
      };

      test("deletes through the Danger Zone", async ({ page, context }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        const id = await createAgent(context, createdNames[0] as string);
        await page.goto(`${base}/admin/agents/${id}`);
        await expect(page.getByText("Danger Zone").first()).toBeVisible();
        page.on("dialog", (d) => d.accept());
        await page.getByRole("button", { name: "Delete agent" }).click();
        await page.waitForURL(/\/admin\/agents\?success=deleted/);
        const gone = await context.request.get(`${base}/agents/${id}`);
        expect(REFUSED).toContain(gone.status());
      });

      test("deletes through the API", async ({ context }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        const id = await createAgent(context, createdNames[1] as string);
        const del = await context.request.delete(`${base}/agents/${id}`);
        expect(del.status()).toBe(200);
        const gone = await context.request.get(`${base}/agents/${id}`);
        expect(REFUSED).toContain(gone.status());
      });

      test("the seeded agents are untouched", async ({ context }) => {
        await harness.signIn(context, EMAILS.owner1);
        const list = (await (
          await context.request.get(`${harness.adminUrl}/agents`)
        ).json()) as { id: string }[];
        expect(list.map((a) => a.id).sort()).toEqual(
          [AGENTS.alpha.id, AGENTS.beta.id].sort(),
        );
      });
    });

    test.describe("owner journeys on the grouped agent page", () => {
      const name = "Grouped Form Agent";

      test("creates an agent through the grouped New Agent form", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        await page.goto(`${harness.adminUrl}/admin/agents/new`);
        await expect(page.locator(".form-section-title")).toHaveText([
          "Overview",
          "Environment & repos",
          "Access & identity",
        ]);
        await page
          .locator('[data-form-section="overview"] input[name="name"]')
          .fill(name);
        await page
          .locator('[data-form-section="environment"] [name="repos"]')
          .fill("e2e-org/grouped-form");
        await page
          .locator('form[action="/admin/agents"] button[type="submit"]')
          .click();
        await page.waitForURL(/\/admin\/agents\/[^/?]+(\?.*)?$/);
        await expect(page.locator("h1")).toContainText(name);
        const id = new URL(page.url()).pathname.split("/")[3] as string;
        const row = (await (
          await context.request.get(`${harness.adminUrl}/agents/${id}`)
        ).json()) as { name: string; repos: string[] };
        expect(row.name).toBe(name);
        expect(row.repos).toEqual(["e2e-org/grouped-form"]);
      });

      test("deletes the agent the grouped form created", async ({
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        const list = (await (
          await context.request.get(`${base}/agents`)
        ).json()) as { id: string; name: string }[];
        const id = list.find((a) => a.name === name)?.id as string;
        expect(id).toBeTruthy();
        const del = await context.request.delete(`${base}/agents/${id}`);
        expect(del.status()).toBe(200);
      });

      // The harness has no provisioner, so the form creates a self-hosted
      // agent, which has no Env Vars card: the env var and policy journeys
      // use the seeded in-cluster agent.
      test("adds an env var on Environment & repos and edits Agent Policy on Policy", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.owner1);
        const base = harness.adminUrl;
        const agentUrl = `${base}/admin/agents/${alpha.id}`;

        await page.goto(`${agentUrl}/environment`);
        const card = page.locator("#env-vars");
        await card
          .locator('input[name="key"][type="text"]')
          .fill("JOURNEY_KEY");
        await card.locator('input[name="value"]').fill("journey-value");
        await card.getByRole("button", { name: "Add" }).click();
        // The add redirects back to Environment & repos (it raises no banner).
        await expect(page).toHaveURL(`${agentUrl}/environment`);
        await expect(page.locator("#env-vars")).toContainText("JOURNEY_KEY");
        const envs = await context.request.get(
          `${base}/agents/${alpha.id}/envs`,
        );
        expect(await envs.text()).toContain("JOURNEY_KEY");

        await page.goto(`${agentUrl}/policy`);
        const policy = page
          .locator(".card")
          .filter({ hasText: "Agent Policy" })
          .first();
        // The starting value must differ so a dropped save cannot pass.
        await expect(policy.locator("#maxFindings")).not.toHaveValue("7");
        await policy.locator("#maxFindings").fill("7");
        await policy.getByRole("button", { name: "Save" }).click();
        await expect(page).toHaveURL(`${agentUrl}/policy`);
        // Reload so the value is read back from storage, not the typed input.
        await page.goto(`${agentUrl}/policy`);
        await expect(page.locator("#maxFindings")).toHaveValue("7");
      });
    });

    test.describe("owner of the agent's account and platform admin manage it", () => {
      for (const [label, email] of [
        ["account owner", EMAILS.owner1],
        ["platform admin", EMAILS.admin],
      ] as const) {
        test(`${label}: controls shown, settings change succeeds`, async ({
          page,
          context,
        }) => {
          await harness.signIn(context, email);
          const base = harness.adminUrl;
          const res = await page.goto(`${base}/admin/agents/${alpha.id}`);
          expect(res?.status()).toBe(200);
          await expect(page.getByText("Danger Zone").first()).toBeVisible();
          const access = await page.goto(
            `${base}/admin/agents/${alpha.id}/access`,
          );
          expect(access?.status()).toBe(200);
          await expect(
            page.locator(`form[action="/admin/agents/${alpha.id}/members"]`),
          ).toHaveCount(1);

          await expectSixTabs(page, base, alpha.id, {
            "Access & identity": ["Members"],
          });
          await expectRetiredUrlsRedirect(page, base, alpha.id);

          const patch = await context.request.patch(
            `${base}/agents/${alpha.id}`,
            {
              data: { cleanupAfterDays: label === "account owner" ? 21 : 22 },
            },
          );
          expect(patch.status()).toBe(200);
          const env = await context.request.post(
            `${base}/admin/agents/${alpha.id}/envs`,
            { form: { key: "E2E_KEY", value: "v" }, maxRedirects: 0 },
          );
          expect(env.status()).toBe(302);
        });
      }
    });
  });
}
