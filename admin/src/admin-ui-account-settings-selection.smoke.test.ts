/**
 * admin/src/admin-ui-account-settings-selection.smoke.test.ts
 * Navbar account selection on Audit events (cookie default, explicit override,
 * all accounts) and the Accounts list highlight.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { makeMockDeps, makeSessionCookie } from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import type { ListAuditEventsOptions } from "./audit-events.ts";

const ACCOUNT_COOKIE = "admin_account";
const SECRET = "test-admin-session-secret-32-bytes!";
const ACCOUNTS = [
  {
    id: "acct-one",
    name: "Account One",
    status: "active",
    memberCount: 1,
    agentCount: 1,
    maxAgents: 3,
    trialExpiresAt: null,
    createdAt: new Date("2024-01-01"),
  },
  {
    id: "acct-two",
    name: "Account Two",
    status: "active",
    memberCount: 1,
    agentCount: 1,
    maxAgents: 3,
    trialExpiresAt: null,
    createdAt: new Date("2024-01-01"),
  },
];

let adminCookie: string;
beforeAll(async () => {
  adminCookie = await makeSessionCookie(
    SECRET,
    "sub-admin",
    "admin@example.com",
    true,
  );
});

function setup() {
  const calls: ListAuditEventsOptions[] = [];
  const app = createAdminUIApp(
    makeMockDeps({
      sessionSecret: SECRET,
      accountCookieName: ACCOUNT_COOKIE,
      auditEvents: {
        list: async (opts?: ListAuditEventsOptions) => {
          calls.push(opts ?? {});
          return { events: [], nextCursor: "next-1" };
        },
      } as never,
      accountServices: {
        accounts: {
          getByMemberEmail: async () => null,
          listWithCounts: async () => ACCOUNTS,
        },
        members: {
          getByEmail: async () => null,
          listByAccount: async () => [],
        },
      } as never,
    }),
  );
  const get = (path: string, accountCookie?: string) =>
    app.request(path, {
      headers: {
        Cookie: `admin_session=${adminCookie}${
          accountCookie ? `; ${ACCOUNT_COOKIE}=${accountCookie}` : ""
        }`,
      },
    });
  return { get, calls };
}

describe("Audit events account selection", () => {
  it("defaults to the cookie account and has no Account ID input", async () => {
    const { get, calls } = setup();
    const res = await get("/admin/audit-events", "acct-two");
    expect(res.status).toBe(200);
    expect(calls[0]?.accountId).toBe("acct-two");
    const html = await res.text();
    expect(html).not.toContain("Account ID <input");
    expect(html).toContain("accountId=acct-two&amp;cursor=next-1");
  });

  it("an explicit accountId overrides the cookie", async () => {
    const { get, calls } = setup();
    await get("/admin/audit-events?accountId=acct-one", "acct-two");
    expect(calls[0]?.accountId).toBe("acct-one");
  });

  it("all accounts: no cookie, or an explicit empty accountId", async () => {
    const { get, calls } = setup();
    await get("/admin/audit-events");
    await get("/admin/audit-events?accountId=", "acct-two");
    expect(calls[0]?.accountId).toBeUndefined();
    expect(calls[1]?.accountId).toBeUndefined();
    const html = await (
      await get("/admin/audit-events?accountId=", "acct-two")
    ).text();
    expect(html).toContain("accountId=&amp;cursor=next-1");
  });
});

describe("Accounts list selection", () => {
  it("marks the selected account only", async () => {
    const { get } = setup();
    const html = await (await get("/admin/accounts", "acct-two")).text();
    expect(html.match(/aria-current="true"/g)).toHaveLength(1);
    expect(html).toContain("Selected");
    const row = html.split("<tr").find((r) => r.includes("Account Two"));
    expect(row).toContain('aria-current="true"');
  });

  it("marks nothing when all accounts are selected", async () => {
    const { get } = setup();
    const html = await (await get("/admin/accounts")).text();
    expect(html).not.toContain('aria-current="true"');
  });
});
