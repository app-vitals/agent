/**
 * admin/src/admin-ui-account-selection.unit.test.ts
 * Precedence of the shared admin-account resolver: explicit ?account= (alias
 * ?accountId=), then the persisted cookie, then all accounts.
 */

import { describe, expect, it } from "bun:test";
import {
  isUnknownAccountId,
  resolveAdminAccountId,
  resolveSingleAdminAccountId,
} from "./admin-ui-account-selection.ts";

const ACCOUNTS = [{ id: "a1" }, { id: "a2" }];

describe("resolveAdminAccountId", () => {
  it("returns undefined with no param and no cookie", () => {
    expect(resolveAdminAccountId({ accounts: ACCOUNTS })).toBeUndefined();
  });

  it("uses the cookie when no param is present", () => {
    expect(resolveAdminAccountId({ accounts: ACCOUNTS, cookie: "a2" })).toBe(
      "a2",
    );
  });

  it("?account= overrides the cookie", () => {
    expect(
      resolveAdminAccountId({
        accounts: ACCOUNTS,
        account: "a1",
        cookie: "a2",
      }),
    ).toBe("a1");
  });

  it("?accountId= is an alias, and ?account= wins over it", () => {
    expect(
      resolveAdminAccountId({
        accounts: ACCOUNTS,
        accountId: "a1",
        cookie: "a2",
      }),
    ).toBe("a1");
    expect(
      resolveAdminAccountId({
        accounts: ACCOUNTS,
        account: "a2",
        accountId: "a1",
      }),
    ).toBe("a2");
  });

  it("an unknown explicit value falls back to all accounts, not the cookie", () => {
    expect(
      resolveAdminAccountId({
        accounts: ACCOUNTS,
        account: "nope",
        cookie: "a2",
      }),
    ).toBeUndefined();
  });

  it("an unknown cookie falls back to all accounts", () => {
    expect(
      resolveAdminAccountId({ accounts: ACCOUNTS, cookie: "nope" }),
    ).toBeUndefined();
  });

  it("an empty explicit value means all accounts", () => {
    expect(
      resolveAdminAccountId({ accounts: ACCOUNTS, account: "", cookie: "a2" }),
    ).toBeUndefined();
  });
});

describe("resolveSingleAdminAccountId", () => {
  const named = [
    { id: "a1", name: "Zeta" },
    { id: "a2", name: "Alpha" },
  ];

  it("falls back to the first account by name, not by order", () => {
    expect(resolveSingleAdminAccountId({ accounts: named })).toBe("a2");
  });

  it("uses the cookie, and an explicit param overrides it", () => {
    expect(resolveSingleAdminAccountId({ accounts: named, cookie: "a1" })).toBe(
      "a1",
    );
    expect(
      resolveSingleAdminAccountId({
        accounts: named,
        accountId: "a2",
        cookie: "a1",
      }),
    ).toBe("a2");
  });

  it("an unknown or empty selection falls back to the first by name", () => {
    expect(resolveSingleAdminAccountId({ accounts: named, cookie: "x" })).toBe(
      "a2",
    );
    expect(
      resolveSingleAdminAccountId({
        accounts: named,
        accountId: "",
        cookie: "a1",
      }),
    ).toBe("a2");
  });

  it("is undefined with no accounts", () => {
    expect(resolveSingleAdminAccountId({ accounts: [] })).toBeUndefined();
  });
});

describe("isUnknownAccountId", () => {
  it("flags only a non-empty id that matches no account", () => {
    expect(isUnknownAccountId(ACCOUNTS, "nope")).toBe(true);
    expect(isUnknownAccountId(ACCOUNTS, "a1")).toBe(false);
    expect(isUnknownAccountId(ACCOUNTS, "")).toBe(false);
    expect(isUnknownAccountId(ACCOUNTS, undefined)).toBe(false);
  });
});
