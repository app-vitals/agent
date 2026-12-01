/**
 * admin/src/timezone-resolver.unit.test.ts
 * Per-request display timezone: user setting, then tz cookie, then deployment
 * default; an invalid value at any level falls through.
 */

import { describe, expect, it } from "bun:test";
import {
  createTimezoneResolver,
  DEFAULT_TIMEZONE,
  parseTzCookie,
  resolveTimezone,
  tzCookieScript,
} from "./timezone-resolver.ts";

describe("resolveTimezone", () => {
  it("prefers the user setting", () => {
    expect(
      resolveTimezone({
        user: "Europe/Paris",
        cookie: "Asia/Tokyo",
        deployment: "UTC",
      }),
    ).toBe("Europe/Paris");
  });

  it("uses the cookie when there is no user setting", () => {
    expect(
      resolveTimezone({ user: null, cookie: "Asia/Tokyo", deployment: "UTC" }),
    ).toBe("Asia/Tokyo");
  });

  it("uses the deployment default when neither is set", () => {
    expect(resolveTimezone({ deployment: "UTC" })).toBe("UTC");
  });

  it("falls back to the built-in default last", () => {
    expect(resolveTimezone({})).toBe(DEFAULT_TIMEZONE);
    expect(DEFAULT_TIMEZONE).toBe("America/Los_Angeles");
  });

  it("falls through an invalid user setting to the cookie", () => {
    expect(resolveTimezone({ user: "Not/AZone", cookie: "Asia/Tokyo" })).toBe(
      "Asia/Tokyo",
    );
  });

  it("falls through an invalid cookie to the deployment default", () => {
    expect(resolveTimezone({ cookie: "bogus", deployment: "UTC" })).toBe("UTC");
  });

  it("falls through an invalid deployment default without throwing", () => {
    expect(resolveTimezone({ user: "x", cookie: "y", deployment: "z" })).toBe(
      DEFAULT_TIMEZONE,
    );
  });
});

describe("parseTzCookie", () => {
  it("reads and decodes the tz cookie", () => {
    expect(parseTzCookie("a=1; tz=America%2FChicago; b=2")).toBe(
      "America/Chicago",
    );
  });
  it("returns undefined when absent or malformed", () => {
    expect(parseTzCookie(undefined)).toBeUndefined();
    expect(parseTzCookie("a=1")).toBeUndefined();
    expect(parseTzCookie("tz=%E0%A4%A")).toBeUndefined();
  });
});

describe("createTimezoneResolver", () => {
  const members = {
    getByEmail: async (e: string) =>
      e === "m@acme.com" ? ({ id: "mem-1" } as never) : null,
  };

  it("resolves the stored setting by the member's id", async () => {
    const resolve = createTimezoneResolver({
      userPrefs: { getTimezone: async (id) => (id === "mem-1" ? "UTC" : null) },
      members,
      deployment: "Asia/Tokyo",
    });
    expect(await resolve({ email: "m@acme.com", cookie: "Europe/Paris" })).toBe(
      "UTC",
    );
  });

  it("uses the cookie for a member with nothing saved", async () => {
    const resolve = createTimezoneResolver({
      userPrefs: { getTimezone: async () => null },
      members,
    });
    expect(await resolve({ email: "m@acme.com", cookie: "Europe/Paris" })).toBe(
      "Europe/Paris",
    );
  });

  it("falls through when the lookup throws or the email is unknown", async () => {
    const boom = createTimezoneResolver({
      userPrefs: {
        getTimezone: async () => {
          throw new Error("db down");
        },
      },
      members,
      deployment: "UTC",
    });
    expect(await boom({ email: "m@acme.com" })).toBe("UTC");
    expect(await boom({ email: "nobody@acme.com" })).toBe("UTC");
    expect(await boom({})).toBe("UTC");
  });

  it("works with no stores at all", async () => {
    const resolve = createTimezoneResolver({});
    expect(await resolve({ cookie: "UTC" })).toBe("UTC");
  });
});

describe("tzCookieScript", () => {
  it("is a script tag that sets the tz cookie from Intl", () => {
    const s = tzCookieScript();
    expect(s.startsWith("<script>")).toBe(true);
    expect(s).toContain("resolvedOptions().timeZone");
    expect(s).toContain("tz=");
  });
});
