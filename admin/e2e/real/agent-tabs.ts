/**
 * admin/e2e/real/agent-tabs.ts
 *
 * Shared assertions for the six agent tabs (Overview, Automation, Environment
 * & repos, Integrations, Access & identity, Policy) and the retired
 * /configuration and /extensions URLs, used by the real-service specs.
 */

import { expect, type Page } from "@playwright/test";

export interface AgentTab {
  label: string;
  path: string;
  /** `.card-title` text of cards every viewer of the tab sees. */
  cards: string[];
}

/** The six tabs in sidebar order, with the cards each held before the regroup. */
export const AGENT_TABS: AgentTab[] = [
  { label: "Overview", path: "", cards: [] },
  { label: "Automation", path: "/automation", cards: ["Cron Jobs"] },
  {
    label: "Environment & repos",
    path: "/environment",
    cards: ["Env Vars", "Repos"],
  },
  {
    label: "Integrations",
    path: "/integrations",
    cards: ["Tools", "Plugins", "Marketplaces"],
  },
  {
    label: "Access & identity",
    path: "/access",
    cards: ["Owner & identities", "Task Store Tokens", "Slack", "GitHub"],
  },
  { label: "Policy", path: "/policy", cards: ["Agent Policy"] },
];

/**
 * Opens every tab, checks it is marked current and shows its cards. `extra`
 * adds cards for viewers who see more (e.g. Members for a manager).
 */
export async function expectSixTabs(
  page: Page,
  baseUrl: string,
  agentId: string,
  extra: Record<string, string[]> = {},
): Promise<void> {
  const agentUrl = `${baseUrl}/admin/agents/${agentId}`;
  for (const tab of AGENT_TABS) {
    const res = await page.goto(`${agentUrl}${tab.path}`);
    expect(res?.status(), tab.label).toBe(200);
    await expect(
      page.locator('nav.settings-sidebar a[aria-current="page"]'),
    ).toHaveText(tab.label);
    for (const card of [...tab.cards, ...(extra[tab.label] ?? [])]) {
      await expect(
        page.locator(".card-title").filter({ hasText: card }).first(),
        `${tab.label}: ${card}`,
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
    ["extensions", "integrations", "Integrations"],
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
