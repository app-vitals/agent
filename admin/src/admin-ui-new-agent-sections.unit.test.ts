import { describe, expect, test } from "bun:test";
import { renderNewLocalAgentPage } from "./admin-ui-pages.ts";

const TYPES = [{ name: "specialist", displayName: "Specialist" }];

function sections(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /<section data-form-section="([^"]+)"[^>]*>([\s\S]*?)<\/section>/g;
  for (const m of html.matchAll(re)) out[m[1] as string] = m[2] as string;
  return out;
}

const FULL = renderNewLocalAgentPage("Dan", TYPES, {
  canProvision: true,
  accountChoices: [{ id: "a1", name: "Acme" }],
  template: { items: [], allowEnv: true },
});

describe("renderNewLocalAgentPage sections", () => {
  test("titles appear in tab order", () => {
    const titles = [
      ...FULL.matchAll(/class="form-section-title">([^<]+)</g),
    ].map((m) => m[1]);
    expect(titles).toEqual([
      "Overview",
      "Connections",
      "Environment &amp; repos",
      "Policy",
    ]);
  });

  test("has no Tools & plugins heading", () => {
    expect(FULL).not.toContain("Tools &amp; plugins</h2>");
  });

  test("Overview holds template, account, specialty, name, runtime in order", () => {
    const s = sections(FULL).overview as string;
    const idx = [
      'id="template-section"',
      'name="accountId"',
      'name="type"',
      'name="name"',
      'name="runtime"',
    ].map((k) => s.indexOf(k));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  test("Environment holds repos, credentials and env overrides", () => {
    const s = sections(FULL).environment as string;
    for (const n of [
      'name="repos"',
      'name="claudeCodeOauthToken"',
      'name="anthropicApiKey"',
      'name="env"',
    ])
      expect(s).toContain(n);
  });

  test("Connections holds Slack, GitHub, restrict and member fields", () => {
    const s = sections(FULL).connections as string;
    for (const n of [
      'id="slack-section"',
      'id="github-section"',
      'name="memberEmails"',
      'name="restrictSlackToMembers"',
    ])
      expect(s).toContain(n);
  });

  test("Policy holds the author allowlist fields", () => {
    const s = sections(FULL).policy as string;
    for (const n of ['name="authorAllowlist"', 'name="patchAuthorAllowlist"'])
      expect(s).toContain(n);
  });

  test("every field name appears exactly once", () => {
    for (const n of [
      "name",
      "type",
      "accountId",
      "runtime",
      "repos",
      "env",
      "memberEmails",
      "authorAllowlist",
      "patchAuthorAllowlist",
      "restrictSlackToMembers",
      "connectSlack",
      "xoxpToken",
      "ghPat",
      "templateDetached",
    ]) {
      const count = FULL.split(`name="${n}"`).length - 1;
      expect(count, n).toBeGreaterThanOrEqual(1);
      if (n !== "runtime") expect(count, n).toBe(1);
    }
  });

  test("runtime toggle targets the Connections section and its Slack/GitHub blocks", () => {
    const s = sections(FULL).connections as string;
    expect(FULL).toContain(
      "getElementById('connections-section').style.display=''",
    );
    for (const id of [
      "restrict-slack-group",
      "slack-section",
      "github-section",
    ]) {
      expect(s).toContain(`id="${id}"`);
      expect(FULL).toContain(`getElementById('${id}').style.display=''`);
    }
  });
});
