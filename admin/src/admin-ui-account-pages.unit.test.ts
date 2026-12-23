/**
 * admin/src/admin-ui-account-pages.unit.test.ts
 * Pure render tests for the account page fragments (SSP-3.2).
 */

import { describe, expect, test } from "bun:test";
import {
  REMOVE_MEMBER_CONFIRM,
  renderAccountPage,
  renderZeroQuotaNotice,
} from "./admin-ui-account-pages.ts";
import { renderAdminToolbar } from "./admin-ui-styles.ts";

const d = new Date("2026-01-01T00:00:00Z");
const account = {
  id: "a1",
  name: "Acme <Co>",
  status: "active",
  maxAgents: 3,
  plan: null,
  trialExpiresAt: null,
  trialExpiryWarnedAt: null,
  createdAt: d,
  updatedAt: d,
};
const members = [
  { id: "m1", accountId: "a1", email: "o@x.com", role: "owner", createdAt: d },
  { id: "m2", accountId: "a1", email: "m@x.com", role: "member", createdAt: d },
];
const invites = [
  {
    id: "i1",
    accountId: "a1",
    email: "new@x.com",
    invitedBy: "o@x.com",
    acceptedAt: null,
    createdAt: d,
  },
];

function render(isOwner: boolean, error?: string) {
  return renderAccountPage({
    userEmail: isOwner ? "o@x.com" : "m@x.com",
    // biome-ignore lint/suspicious/noExplicitAny: partial fixture
    account: account as any,
    agentCount: 2,
    // biome-ignore lint/suspicious/noExplicitAny: partial fixture
    members: members as any,
    // biome-ignore lint/suspicious/noExplicitAny: partial fixture
    invites: invites as any,
    isOwner,
    error,
  });
}

describe("renderAccountPage", () => {
  test("shows escaped name, quota used/max, members and pending invites", () => {
    const html = render(true);
    expect(html).toContain("Acme &lt;Co&gt;");
    expect(html).not.toContain("Acme <Co>");
    expect(html).toContain("2 / 3");
    expect(html).toContain("o@x.com");
    expect(html).toContain("new@x.com");
  });

  test("owner sees management forms", () => {
    const html = render(true);
    expect(html).toContain('action="/admin/account/invite"');
    expect(html).toContain('action="/admin/account/invites/revoke"');
    expect(html).toContain('action="/admin/account/members/remove"');
    expect(html).toContain('action="/admin/account/members/promote"');
    expect(html).toContain('action="/admin/account/members/demote"');
    expect(html).toContain('action="/admin/account/rename"');
  });

  test("owner sees exactly one Edit control per member row", () => {
    const html = render(true);
    expect(html.match(/<summary[^>]*>Edit<\/summary>/g)?.length).toBe(
      members.length,
    );
  });

  test("member rows have no top-level Demote/Make owner/Remove buttons", () => {
    const outsidePopovers = render(true).replace(
      /<details[\s\S]*?<\/details>/g,
      "",
    );
    expect(outsidePopovers).not.toContain("members/promote");
    expect(outsidePopovers).not.toContain("members/demote");
    expect(outsidePopovers).not.toContain("members/remove");
    expect(outsidePopovers).not.toContain(">Demote<");
    expect(outsidePopovers).not.toContain(">Make owner<");
    expect(outsidePopovers).not.toContain(">Remove<");
  });

  test("member popover offers Make owner and Remove, not Make member", () => {
    const html = render(true);
    const rowStart = html.indexOf("m@x.com</td>");
    const row = html.slice(rowStart, html.indexOf("</tr>", rowStart));
    expect(row).toContain("<details");
    expect(row).toContain('action="/admin/account/members/promote"');
    expect(row).toContain(">Make owner</button>");
    expect(row).not.toContain("members/demote");
    expect(row).not.toContain(">Make member</button>");
    expect(row).toContain('action="/admin/account/members/remove"');
    expect(row).toContain(">Remove</button>");
    expect(row).toContain("btn-danger");
  });

  test("owner popover offers Make member and Remove, not Make owner", () => {
    const html = render(true);
    const rowStart = html.indexOf("o@x.com</td>");
    const row = html.slice(rowStart, html.indexOf("</tr>", rowStart));
    expect(row).toContain("<details");
    expect(row).toContain('action="/admin/account/members/demote"');
    expect(row).toContain(">Make member</button>");
    expect(row).not.toContain("members/promote");
    expect(row).not.toContain(">Make owner</button>");
    expect(row).toContain('action="/admin/account/members/remove"');
    expect(row).toContain(">Remove</button>");
  });

  test("owner members table wrapper does not clip the Edit popover", () => {
    const html = render(true);
    expect(html).toContain(
      '<div class="data-table-wrapper" style="overflow:visible">',
    );
  });

  test("remove form in the Edit popover confirms REMOVE_MEMBER_CONFIRM", () => {
    const html = render(true);
    expect(html).toContain(
      `onsubmit="return confirm('${REMOVE_MEMBER_CONFIRM}')"`,
    );
    expect(html).toContain("notification settings are removed");
  });

  test("member sees read-only page with no Edit control or actions column", () => {
    const html = render(false);
    expect(html).not.toContain('action="/admin/account/');
    expect(html).not.toContain(">Edit</summary>");
    expect(html).not.toContain(">Edit</button>");
    expect(html).not.toContain("<th></th>");
    expect(html).toContain("m@x.com");
  });

  test("renders an escaped error", () => {
    expect(render(true, "bad <b>")).toContain("bad &lt;b&gt;");
  });
});

describe("renderZeroQuotaNotice", () => {
  test("shows a neutral limit message with no contact address", () => {
    const html = renderZeroQuotaNotice();
    expect(html).toContain("This account has reached its agent limit.");
    expect(html).not.toContain("trial");
    expect(html).not.toContain("mailto:");
  });

  test("carries no create button", () => {
    const html = renderZeroQuotaNotice();
    expect(html).not.toContain("<button");
    expect(html).not.toContain("+ New agent");
  });
});

describe("renderAdminToolbar account nav", () => {
  test("no top-level Account entry (Settings covers it, SGL-2.3)", () => {
    expect(renderAdminToolbar("u", "/admin/agents")).not.toContain(
      'href="/admin/account"',
    );
  });
});

describe("renderAccountPage in the settings shell", () => {
  test("renders inside the layout with Account active and Settings in the toolbar", () => {
    const html = render(true);
    expect(html).toContain("settings-sidebar");
    expect(html).toContain(
      '<a class="settings-nav-link" href="/admin/account" aria-current="page">Account</a>',
    );
  });
  test("Accounts nav item only for admins", () => {
    expect(render(true)).not.toContain('href="/admin/accounts"');
  });
});
