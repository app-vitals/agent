import { describe, expect, it } from "bun:test";
import { createIsAdminSession, isAdminSession } from "./admin-session.ts";

const list = ["Admin@Example.com", "ops@example.com"];

describe("isAdminSession", () => {
  it("is admin for a listed email", () => {
    expect(
      isAdminSession(
        { adminAllowedEmails: list },
        { userId: "u1", email: "ops@example.com" },
      ),
    ).toBe(true);
  });

  it("is not admin for an unlisted email even when the cookie claims admin", () => {
    expect(
      isAdminSession(
        { adminAllowedEmails: list },
        { userId: "u1", email: "eve@example.com", isAdmin: true },
      ),
    ).toBe(false);
  });

  it("matches case-insensitively on both sides", () => {
    const policy = { adminAllowedEmails: list };
    expect(
      isAdminSession(policy, { userId: "u", email: "ADMIN@example.COM" }),
    ).toBe(true);
    expect(
      isAdminSession(policy, { userId: "u", email: "OPS@EXAMPLE.COM" }),
    ).toBe(true);
  });

  it("keeps the dev-login session admin only when dev auth is on", () => {
    const dev = { userId: "dev", email: "dev@localhost", isAdmin: true };
    expect(
      isAdminSession({ adminAllowedEmails: [], devAuthEnabled: true }, dev),
    ).toBe(true);
    expect(
      isAdminSession({ adminAllowedEmails: [], devAuthEnabled: false }, dev),
    ).toBe(false);
    expect(isAdminSession({ adminAllowedEmails: [] }, dev)).toBe(false);
  });

  it("does not grant the dev carve-out to other users or without the claim", () => {
    const policy = { adminAllowedEmails: [], devAuthEnabled: true };
    expect(
      isAdminSession(policy, { userId: "u1", email: "x@y.z", isAdmin: true }),
    ).toBe(false);
    expect(
      isAdminSession(policy, {
        userId: "dev",
        email: "dev@localhost",
        isAdmin: false,
      }),
    ).toBe(false);
  });

  it("denies everyone with an empty list", () => {
    expect(
      isAdminSession(
        { adminAllowedEmails: [] },
        { userId: "u", email: "a@b.c" },
      ),
    ).toBe(false);
  });

  it("createIsAdminSession binds the policy", () => {
    const fn = createIsAdminSession({ adminAllowedEmails: list });
    expect(fn({ userId: "u", email: "admin@example.com" })).toBe(true);
    expect(fn({ userId: "u", email: "nobody@example.com" })).toBe(false);
  });
});
