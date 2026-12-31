/**
 * admin/src/admin-ui-secrets-pages.unit.test.ts
 * Pure string assertions for the Settings > Secrets renderers.
 */

import { describe, expect, test } from "bun:test";
import {
  renderSecretDeletePage,
  renderSecretsPage,
  secretUsageStamp,
} from "./admin-ui-secrets-pages.ts";
import type { AccountSecretUsage, AccountSecretView } from "./secret-store.ts";

const unused: AccountSecretUsage = { agents: [], templates: [] };

const used: AccountSecretUsage = {
  agents: [
    {
      attachmentId: "a1",
      agentId: "g1",
      agentName: "Direct Agent",
      delivery: "broker",
    },
  ],
  templates: [
    {
      attachmentId: "a2",
      templateId: "t1",
      specialty: "specialist",
      delivery: "exposed",
      agents: [
        { agentId: "g2", agentName: "First Follower" },
        { agentId: "g3", agentName: "Second Follower" },
      ],
    },
  ],
};

const secret = (usage: AccountSecretUsage): AccountSecretView => ({
  id: "s/1",
  accountId: "acct-1",
  name: "WIDGET_TOKEN",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-03-04T01:00:00Z"),
  usage,
});

const base = {
  userEmail: "owner@example.com",
  accountId: "acct-1",
  accountName: "Example <Co>",
  timezone: "UTC",
  specialtyLabel: (s: string) => `Type ${s}`,
};

describe("renderSecretsPage", () => {
  test("shows an empty state and the add form", () => {
    const html = renderSecretsPage({ ...base, secrets: [] });
    expect(html).toContain("No secrets yet.");
    expect(html).toContain('action="/admin/settings/secrets"');
    expect(html).toContain("Example &lt;Co&gt;");
  });

  test("dates a change in the viewer's timezone", () => {
    const secrets = [secret(unused)];
    expect(renderSecretsPage({ ...base, secrets })).toContain("3/4/2026");
    expect(
      renderSecretsPage({
        ...base,
        secrets,
        timezone: "America/Los_Angeles",
      }),
    ).toContain("3/3/2026");
  });

  test("encodes ids in actions and links", () => {
    const html = renderSecretsPage({ ...base, secrets: [secret(unused)] });
    expect(html).toContain('action="/admin/settings/secrets/s%2F1/replace"');
    expect(html).toContain(
      'href="/admin/settings/secrets/s%2F1/delete?accountId=acct-1"',
    );
  });
});

describe("renderSecretDeletePage", () => {
  test("lists each template with the agents following it", () => {
    const html = renderSecretDeletePage({ ...base, secret: secret(used) });
    expect(html).toContain("Direct Agent");
    expect(html).toContain("Type specialist");
    expect(html).toContain("First Follower, Second Follower");
    expect(html).toContain("Delete anyway");
  });

  test("says when a template has no followers yet", () => {
    const html = renderSecretDeletePage({
      ...base,
      secret: secret({
        agents: [],
        templates: [
          {
            attachmentId: "a2",
            templateId: "t1",
            specialty: "specialist",
            delivery: "broker",
            agents: [],
          },
        ],
      }),
    });
    expect(html).toContain("Type specialist");
    expect(html).toContain("no agents follow it yet");
  });
});

describe("secretUsageStamp", () => {
  test("is empty for an unused secret", () => {
    expect(secretUsageStamp(unused)).toBe("");
  });

  test("ignores order and changes when the usage does", () => {
    const template = used.templates[0];
    if (!template) throw new Error("fixture");
    const reordered: AccountSecretUsage = {
      agents: used.agents,
      templates: [{ ...template, agents: [...template.agents].reverse() }],
    };
    expect(secretUsageStamp(reordered)).toBe(secretUsageStamp(used));
    const fewer: AccountSecretUsage = {
      agents: used.agents,
      templates: [{ ...template, agents: template.agents.slice(1) }],
    };
    expect(secretUsageStamp(fewer)).not.toBe(secretUsageStamp(used));
  });
});
