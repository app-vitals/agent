/**
 * admin/e2e/real/agent-tabs.ts
 *
 * Shared assertions for the six agent tabs (Overview, Automation, Connections,
 * Environment & repos, Tools & plugins, Policy) and the retired
 * /configuration, /extensions, /integrations and /access URLs, used by the
 * real-service specs.
 */

import { expect, type Page } from "@playwright/test";

export interface AgentTab {
  label: string;
  path: string;
  /** `.card-title` text of cards every manager of the agent sees. */
  cards: string[];
}

/** The six tabs in sidebar order, with the cards each holds. */
export const AGENT_TABS: AgentTab[] = [
  { label: "Overview", path: "", cards: ["People"] },
  { label: "Automation", path: "/automation", cards: ["Cron Jobs"] },
  { label: "Connections", path: "/connections", cards: ["Slack", "GitHub"] },
  {
    label: "Environment & repos",
    path: "/environment",
    cards: ["Env Vars", "Repos"],
  },
  {
    label: "Tools & plugins",
    path: "/tools",
    cards: ["Tools", "Plugins", "Marketplaces"],
  },
  {
    label: "Policy",
    path: "/policy",
    cards: [
      "Agent Policy",
      "Author allowlist (review)",
      "Author allowlist (patch)",
    ],
  },
];

/**
 * Opens every tab, checks it is marked current and shows its cards. The viewer
 * manages the agent, so Overview also has the members form.
 */
export async function expectSixTabs(
  page: Page,
  baseUrl: string,
  agentId: string,
): Promise<void> {
  const agentUrl = `${baseUrl}/admin/agents/${agentId}`;
  for (const tab of AGENT_TABS) {
    const res = await page.goto(`${agentUrl}${tab.path}`);
    expect(res?.status(), tab.label).toBe(200);
    await expect(
      page.locator('nav.settings-sidebar a[aria-current="page"]'),
    ).toHaveText(tab.label);
    for (const card of tab.cards) {
      await expect(
        page.locator(".card-title").filter({ hasText: card }).first(),
        `${tab.label}: ${card}`,
      ).toBeVisible();
    }
    if (tab.path === "") {
      await expect(
        page.locator(`form[action="/admin/agents/${agentId}/members"]`),
      ).toBeVisible();
    }
  }
}

/** The retired section URLs land on their replacement, keeping the query. */
export async function expectRetiredUrlsRedirect(
  page: Page,
  baseUrl: string,
  agentId: string,
): Promise<void> {
  const agentUrl = `${baseUrl}/admin/agents/${agentId}`;
  for (const [retired, target, label] of [
    ["configuration", "environment", "Environment & repos"],
    ["extensions", "tools", "Tools & plugins"],
    ["integrations", "tools", "Tools & plugins"],
    ["access", "connections", "Connections"],
  ] as const) {
    await page.goto(`${agentUrl}/${retired}?success=services_saved`);
    await expect(page).toHaveURL(
      `${agentUrl}/${target}?success=services_saved`,
    );
    await expect(
      page.locator('nav.settings-sidebar a[aria-current="page"]'),
    ).toHaveText(label);
    await expect(page.getByText("Services saved.")).toBeVisible();
  }
}
