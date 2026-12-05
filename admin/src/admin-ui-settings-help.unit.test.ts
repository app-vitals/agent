import { describe, expect, test } from "bun:test";
import { renderAccountsListPage } from "./admin-ui-accounts-pages.ts";
import {
  type GheApp,
  renderGithubEnterpriseSettingsPage,
} from "./admin-ui-github-enterprise-pages.ts";
import { HELP_CATALOGUE } from "./admin-ui-help-catalogue.ts";
import { renderInstallationReposBody } from "./admin-ui-installation-repos-pages.ts";
import {
  managedByBadge,
  renderTemplatesPage,
  type TemplatesPageOpts,
} from "./admin-ui-templates-pages.ts";

const count = (html: string, needle: string) => html.split(needle).length - 1;
const tipCount = (html: string, id: string) => count(html, `id="help-${id}"`);

const d = new Date("2026-01-01T00:00:00Z");
const account = (id: string) => ({
  id,
  name: `Acme ${id}`,
  status: "active",
  maxAgents: 3,
  plan: "pro",
  trialExpiresAt: d,
  trialExpiryWarnedAt: null,
  createdAt: d,
  updatedAt: d,
  agentCount: 1,
  memberCount: 1,
});

function app(role: "installer" | "lookup"): GheApp {
  return {
    role,
    appId: "1",
    slug: `acme-${role}`,
    enterpriseSlug: null,
    keySet: true,
    lastValidationStatus: "valid",
    lastValidatedAt: null,
    lastValidationError: null,
    createdAt: "2026-11-09T11:00:00.000Z",
    updatedAt: "2026-11-09T11:00:00.000Z",
  };
}

describe("settings page help tooltips", () => {
  test("accounts list renders Status and Trial expires tips once with several rows", () => {
    const html = renderAccountsListPage({
      userEmail: "a@x.com",
      accounts: [account("a1"), account("a2")],
      owners: new Map(),
    });
    expect(tipCount(html, "account-status")).toBe(1);
    expect(tipCount(html, "account-trial-expires")).toBe(1);
  });

  test("templates page renders the Helm badge tip once and no badge title", () => {
    const base: TemplatesPageOpts = {
      userEmail: "a@x.com",
      accountOptions: [{ value: "", label: "Deployment-wide" }],
      specialtyOptions: [{ value: "", label: "All agent types" }],
      accountId: "",
      specialty: "",
      items: [
        { kind: "env", key: "A", payload: {}, managedBy: "helm" },
        { kind: "env", key: "B", payload: {}, managedBy: "helm" },
      ] as TemplatesPageOpts["items"],
      templateExists: true,
    };
    const html = renderTemplatesPage(base);
    expect(tipCount(html, "badge-from-helm-values")).toBe(1);
    expect(count(html, "from Helm values</span>")).toBe(2);
    expect(html).not.toContain("edits are overwritten on the next admin");
    expect(managedByBadge({ managedBy: "helm" })).not.toContain("title=");
  });

  test("GitHub enterprise page renders the fallback tip once across both cards", () => {
    const html = renderGithubEnterpriseSettingsPage({
      userEmail: "a@x.com",
      accountId: "a1",
      status: { configured: false, installer: null, lookup: null },
      defaultStatus: {
        configured: true,
        installer: app("installer"),
        lookup: app("lookup"),
      },
    });
    expect(count(html, "Deployment-wide fallback</span>")).toBe(2);
    expect(tipCount(html, "deployment-wide-fallback")).toBe(1);
  });

  test("GitHub enterprise page omits the fallback tip without a fallback badge", () => {
    const html = renderGithubEnterpriseSettingsPage({
      userEmail: "a@x.com",
      status: { configured: false, installer: null, lookup: null },
    });
    expect(tipCount(html, "deployment-wide-fallback")).toBe(0);
  });

  test("installation repos render push tips once across orgs and no row titles", () => {
    const html = renderInstallationReposBody({
      orgs: [
        {
          org: "one",
          repos: [
            { fullName: "one/a", userCanPush: true },
            { fullName: "one/b", userCanPush: false },
          ],
        },
        { org: "two", repos: [{ fullName: "two/a", userCanPush: true }] },
      ],
    });
    expect(tipCount(html, "badge-user-can-push")).toBe(1);
    expect(tipCount(html, "badge-user-cannot-push")).toBe(1);
    expect(html).not.toContain('title="The bound user');
  });

  test("new catalogue entries stay within the summary limit", () => {
    for (const id of [
      "account-status",
      "account-trial-expires",
      "deployment-wide-fallback",
      "badge-from-helm-values",
      "badge-user-can-push",
      "badge-user-cannot-push",
    ] as const) {
      expect(HELP_CATALOGUE[id].summary.length).toBeLessThanOrEqual(280);
    }
  });
});
