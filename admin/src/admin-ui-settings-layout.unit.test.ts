/**
 * admin/src/admin-ui-settings-layout.unit.test.ts
 * Pure string assertions for renderSettingsLayout (SGL-1.1).
 */

import { describe, expect, test } from "bun:test";
import {
  buildSettingsNav,
  filterSettingsNavForRole,
  firstVisibleSettingsItem,
  renderSettingsLayout,
  type SettingsNav,
} from "./admin-ui-settings-layout.ts";

const nav: SettingsNav = {
  sections: [
    {
      label: "Account",
      items: [
        { label: "Profile", path: "/admin/settings/profile" },
        { label: "Tokens", path: "/admin/settings/tokens" },
      ],
    },
    {
      label: "Admin",
      items: [
        { label: "Users", path: "/admin/settings/users", adminOnly: true },
      ],
    },
  ],
};

const render = (over: Record<string, unknown> = {}) =>
  renderSettingsLayout({
    userName: "dan",
    title: "Profile",
    nav,
    active: "/admin/settings/profile",
    body: "<p>BODY</p>",
    ...over,
  });

describe("renderSettingsLayout", () => {
  test("marks the active item with aria-current and only that item", () => {
    const html = render();
    const matches = html.match(/aria-current="page"/g) ?? [];
    // one in desktop nav, one in mobile details
    expect(matches.length).toBe(2);
    expect(html).toMatch(
      /<a [^>]*href="\/admin\/settings\/profile"[^>]*aria-current="page"/,
    );
    expect(html).not.toMatch(
      /href="\/admin\/settings\/tokens"[^>]*aria-current/,
    );
  });

  test("renders section labels, title H1, body and toolbar", () => {
    const html = render();
    expect(html).toContain("Account");
    expect(html).toContain("<h1");
    expect(html).toContain("Profile</h1>");
    expect(html).toContain("<p>BODY</p>");
    expect(html).toContain('class="vos-page');
    expect(html).toContain('class="vos-page vos-page-wide vos-page-settings"');
    expect(html).toContain("vos-toolbar");
  });

  test("filters adminOnly items and drops empty sections unless isAdmin", () => {
    const html = render();
    expect(html).not.toContain("Users");
    expect(html).not.toContain(">Admin<");
    const admin = render({ isAdmin: true });
    expect(admin).toContain("Users");
    expect(admin).toContain(">Admin<");
  });

  test("escapes title, labels, paths and active", () => {
    const evil: SettingsNav = {
      sections: [
        {
          label: "<s>sec</s>",
          items: [{ label: "<b>x</b>", path: '/a"onclick="y' }],
        },
      ],
    };
    const html = render({
      title: "<script>t</script>",
      nav: evil,
      active: '/a"onclick="y',
    });
    expect(html).not.toContain("<script>t");
    expect(html).not.toContain("<b>x</b>");
    expect(html).not.toContain("<s>sec");
    expect(html).not.toContain('"onclick="y');
    expect(html).toContain("&lt;script&gt;t&lt;/script&gt;");
  });

  test("renders desktop nav and mobile details with active label summary", () => {
    const html = render();
    expect(html).toContain('<nav class="settings-sidebar"');
    expect(html).toContain('<details class="settings-nav-mobile"');
    expect(html).toMatch(/<summary[^>]*>Profile<\/summary>/);
    expect(html.match(/href="\/admin\/settings\/tokens"/g)?.length).toBe(2);
  });

  test("toolbarPath defaults to active", () => {
    const withPath = render({ toolbarPath: "/admin/settings" });
    expect(withPath).toContain("vos-toolbar");
  });
});

describe("buildSettingsNav / firstVisibleSettingsItem (SGL-2.2)", () => {
  const both = { githubEnterprise: true, templates: true };
  test("Platform section lists GHE (ownerOnly) then Templates", () => {
    expect(buildSettingsNav(both)).toEqual({
      sections: [
        {
          label: "Platform",
          items: [
            {
              label: "GitHub Enterprise",
              path: "/admin/settings/github-enterprise",
              ownerOnly: true,
            },
            {
              label: "Templates",
              path: "/admin/settings/templates",
              ownerOnly: true,
            },
          ],
        },
      ],
    });
  });
  test("Audit events is an owner-visible Platform item", () => {
    expect(buildSettingsNav({ auditEvents: true })).toEqual({
      sections: [
        {
          label: "Platform",
          items: [
            {
              label: "Audit events",
              path: "/admin/audit-events",
              ownerOnly: true,
            },
          ],
        },
      ],
    });
  });
  test("omits unregistered features and empty sections", () => {
    expect(buildSettingsNav({})).toEqual({ sections: [] });
    expect(
      buildSettingsNav({ templates: true }).sections[0]?.items.map(
        (i) => i.label,
      ),
    ).toEqual(["Templates"]);
  });
  test("merges extension items into Platform or new sections", () => {
    const nav = buildSettingsNav({
      ...both,
      extraItems: [
        { section: "Platform", label: "A", path: "/a" },
        { section: "Extras", label: "B", path: "/b" },
      ],
    });
    expect(nav.sections.map((s) => s.label)).toEqual(["Platform", "Extras"]);
    expect(nav.sections[0]?.items.map((i) => i.label)).toEqual([
      "GitHub Enterprise",
      "Templates",
      "A",
    ]);
  });
  test("first visible item respects the viewer role", () => {
    const nav = buildSettingsNav(both);
    expect(firstVisibleSettingsItem(nav, "admin")?.label).toBe(
      "GitHub Enterprise",
    );
    expect(firstVisibleSettingsItem(nav, "owner")?.label).toBe(
      "GitHub Enterprise",
    );
    expect(firstVisibleSettingsItem(nav, "member")).toBeUndefined();
    expect(
      firstVisibleSettingsItem(
        buildSettingsNav({ githubEnterprise: true }),
        "member",
      ),
    ).toBeUndefined();
  });
  test("a member lands on the unflagged Notifications item", () => {
    const nav = buildSettingsNav({
      ...both,
      accounts: true,
      extraItems: [
        { section: "Account", label: "Notifications", path: "/n" },
        {
          section: "Platform",
          label: "System crons",
          path: "/c",
          adminOnly: true,
        },
      ],
    });
    expect(firstVisibleSettingsItem(nav, "member")).toBeDefined();
    expect(
      firstVisibleSettingsItem(
        filterSettingsNavForRole(nav, "member"),
        "member",
      )?.label,
    ).toBe("Notifications");
  });
});

describe("filterSettingsNavForRole (ACM-7.2)", () => {
  const nav = buildSettingsNav({
    githubEnterprise: true,
    images: true,
    allowedServices: true,
    templates: true,
    slackConfigToken: true,
    accounts: true,
    extraItems: [
      { section: "Account", label: "Notifications", path: "/n" },
      {
        section: "Platform",
        label: "System crons",
        path: "/c",
        adminOnly: true,
      },
    ],
  });
  const labels = (role: Parameters<typeof filterSettingsNavForRole>[1]) =>
    filterSettingsNavForRole(nav, role).sections.flatMap((s) =>
      s.items.map((i) => i.label),
    );

  test("flags GitHub Enterprise, Registries, Images, Templates, Allowed services and Slack config token ownerOnly", () => {
    const items = nav.sections.flatMap((s) => s.items);
    const flag = (l: string) => items.find((i) => i.label === l);
    expect(flag("Registries")?.ownerOnly).toBe(true);
    expect(flag("Registries")?.adminOnly).toBeUndefined();
    expect(flag("Images")?.ownerOnly).toBe(true);
    expect(flag("Images")?.adminOnly).toBeUndefined();
    expect(flag("Templates")?.ownerOnly).toBe(true);
    expect(flag("Allowed services")?.ownerOnly).toBe(true);
    expect(flag("Allowed services")?.adminOnly).toBeUndefined();
    expect(flag("Slack config token")?.ownerOnly).toBe(true);
    expect(flag("GitHub Enterprise")?.ownerOnly).toBe(true);
    expect(flag("GitHub Enterprise")?.adminOnly).toBeUndefined();
    expect(flag("Notifications")?.ownerOnly).toBeUndefined();
  });
  test("admin sees every item", () => {
    expect(labels("admin")).toEqual([
      "Account",
      "Accounts",
      "Notifications",
      "GitHub Enterprise",
      "Registries",
      "Images",
      "Allowed services",
      "Slack config token",
      "Templates",
      "System crons",
    ]);
  });
  test("owner sees all non-adminOnly items", () => {
    expect(labels("owner")).toEqual([
      "Account",
      "Notifications",
      "GitHub Enterprise",
      "Registries",
      "Images",
      "Allowed services",
      "Slack config token",
      "Templates",
    ]);
  });
  test("member sees only unflagged items and not Account", () => {
    expect(labels("member")).toEqual(["Notifications"]);
    expect(labels("member")).not.toContain("Registries");
    expect(labels("member")).not.toContain("Images");
  });
  test("no role behaves like a member except Account is left to the caller", () => {
    expect(labels(null)).toContain("Notifications");
    expect(labels(null)).not.toContain("Templates");
  });
  test("renderSettingsLayout hides ownerOnly unless isOwner or isAdmin", () => {
    const base = { userName: "u", title: "T", nav, active: "/n", body: "" };
    expect(renderSettingsLayout(base)).not.toContain("Templates");
    expect(renderSettingsLayout({ ...base, isOwner: true })).toContain(
      "Templates",
    );
    expect(renderSettingsLayout({ ...base, isAdmin: true })).toContain(
      "Templates",
    );
  });
});

describe("settings nav reorg: Personal / Account sections", () => {
  const nav = buildSettingsNav({
    preferences: true,
    accounts: true,
    templates: true,
    extraItems: [{ section: "Personal", label: "Profile", path: "/profile" }],
  });
  const section = (n: SettingsNav, label: string) =>
    n.sections.find((s) => s.label === label)?.items.map((i) => i.label);

  test("Preferences lives under Personal, not Account", () => {
    expect(section(nav, "Personal")).toContain("Preferences");
    expect(section(nav, "Account")).not.toContain("Preferences");
  });
  test("Accounts lives under Account, not Platform", () => {
    expect(section(nav, "Account")).toEqual(["Account", "Accounts"]);
    expect(section(nav, "Platform")).not.toContain("Accounts");
  });
  test("admin sees both Account items; owner sees Account only", () => {
    expect(section(filterSettingsNavForRole(nav, "admin"), "Account")).toEqual([
      "Account",
      "Accounts",
    ]);
    expect(section(filterSettingsNavForRole(nav, "owner"), "Account")).toEqual([
      "Account",
    ]);
  });
  test("a member's resolved nav has no Account section or Accounts item", () => {
    const member = filterSettingsNavForRole(nav, "member");
    expect(member.sections.map((s) => s.label)).not.toContain("Account");
    const labels = member.sections.flatMap((s) => s.items.map((i) => i.label));
    expect(labels).not.toContain("Account");
    expect(labels).not.toContain("Accounts");
    expect(section(member, "Personal")).toContain("Preferences");
  });
  test("an extension item targeting Personal merges into the Preferences section", () => {
    expect(nav.sections.filter((s) => s.label === "Personal")).toHaveLength(1);
    expect(section(nav, "Personal")).toEqual(["Preferences", "Profile"]);
  });
});

describe("settings page help", () => {
  const HELP = {
    summary: "Groups <your> settings.",
    docsHref: "https://shipwrightharness.com/docs/widgets#settings",
  };

  test("no help leaves the sidebar without a tooltip", () => {
    expect(render()).not.toContain("data-page-help");
  });

  test("help on the nav renders once, at the top of the sidebar", () => {
    const html = render({ nav: { ...nav, help: HELP } });
    expect(html.split('id="page-help-settings"').length - 1).toBe(1);
    expect(html).toContain(
      '<nav class="settings-sidebar" aria-label="Settings"><div class="settings-nav-help" data-page-help="settings">',
    );
    expect(html).toContain("Groups &lt;your&gt; settings.");
    expect(html).toContain(HELP.docsHref);
  });

  test("buildSettingsNav carries the help, and role filtering keeps it", () => {
    const built = buildSettingsNav({ preferences: true, help: HELP });
    expect(built.help).toEqual(HELP);
    expect(filterSettingsNavForRole(built, "member").help).toEqual(HELP);
    expect(buildSettingsNav({ preferences: true }).help).toBeUndefined();
  });
});
