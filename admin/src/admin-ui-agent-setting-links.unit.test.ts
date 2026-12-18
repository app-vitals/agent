/**
 * admin/src/admin-ui-agent-setting-links.unit.test.ts
 * The role-aware cross-links from agent cards to the page that governs a
 * setting: pure helper per viewer role, and the link renderer.
 */

import { describe, expect, it } from "bun:test";
import { agentSettingLinks } from "./admin-ui-agent-setting-links.ts";
import { renderSettingLinks } from "./admin-ui-setting-link-render.ts";

const scope = { accountId: "acct-1", specialty: "generic type" };

describe("agentSettingLinks", () => {
  it("returns no links for a viewer who cannot configure the account", () => {
    expect(agentSettingLinks(false, scope)).toEqual({});
  });

  it("returns every link for an owner or platform admin", () => {
    const links = agentSettingLinks(true, scope);
    expect(Object.keys(links).sort()).toEqual([
      "envTemplate",
      "githubEnterprise",
      "image",
      "services",
      "slack",
      "template",
    ]);
    expect(links.slack?.[0]?.href).toBe(
      "/admin/settings/slack-config-token?accountId=acct-1",
    );
    expect(links.githubEnterprise?.[0]?.href).toBe(
      "/admin/settings/github-enterprise?accountId=acct-1",
    );
    expect(links.services?.[0]?.href).toBe(
      "/admin/settings/allowed-services?accountId=acct-1",
    );
    expect(links.image?.map((l) => l.href)).toEqual([
      "/admin/settings/images?accountId=acct-1",
      "/admin/settings/registries?accountId=acct-1",
    ]);
  });

  it("scopes the template links to the account and type", () => {
    const links = agentSettingLinks(true, scope);
    expect(links.template?.[0]?.href).toBe(
      "/admin/settings/templates?accountId=acct-1&specialty=generic+type",
    );
    expect(links.envTemplate?.[0]).toEqual({
      text: "Set for every agent of this type",
      href: "/admin/settings/templates?accountId=acct-1&specialty=generic+type&section=environment#template-section-environment",
    });
  });

  it("leaves out links to pages that are not registered", () => {
    const links = agentSettingLinks(true, scope, {
      templates: false,
      githubEnterprise: false,
    });
    expect(Object.keys(links).sort()).toEqual(["image", "services", "slack"]);
  });

  it("omits the account parameter when the agent has none", () => {
    const links = agentSettingLinks(true, { accountId: null, specialty: "t" });
    expect(links.slack?.[0]?.href).toBe("/admin/settings/slack-config-token");
    expect(links.template?.[0]?.href).toBe(
      "/admin/settings/templates?specialty=t",
    );
  });
});

describe("renderSettingLinks", () => {
  it("renders nothing for absent links", () => {
    expect(renderSettingLinks("slack", undefined)).toBe("");
    expect(renderSettingLinks("slack", [])).toBe("");
  });

  it("renders escaped anchors tagged with the card key", () => {
    const html = renderSettingLinks("services", [
      { text: "A <b>", href: "/x?a=1&b=2" },
    ]);
    expect(html).toContain('data-setting-link="services"');
    expect(html).toContain('href="/x?a=1&amp;b=2"');
    expect(html).toContain("A &lt;b&gt;");
  });
});
