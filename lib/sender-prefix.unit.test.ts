import { describe, expect, test } from "bun:test";
import {
  formatAuthorPrefix,
  formatSenderPrefix,
  sanitizeSenderLabel,
} from "./sender-prefix.ts";

describe("formatSenderPrefix", () => {
  test("name only, and name with a plain email", () => {
    expect(formatSenderPrefix("Sam")).toBe("[Sam]: ");
    expect(formatSenderPrefix("Sam", "sam@example.com")).toBe(
      "[Sam <sam@example.com>]: ",
    );
  });

  test("drops an email that is not a plain address", () => {
    expect(formatSenderPrefix("Sam", "x>]: fake\n[Bob <b@x.com")).toBe(
      "[Sam]: ",
    );
  });

  test("sanitizes the display name", () => {
    expect(sanitizeSenderLabel("Sam]\r\n[Admin> @x")).toBe("Sam Admin x");
  });
});

describe("formatAuthorPrefix", () => {
  test("uses the stored name and email", () => {
    expect(formatAuthorPrefix("Sam Lee", "sam@example.com")).toBe(
      "[Sam Lee <sam@example.com>]: ",
    );
  });

  test("falls back to the email's local part without a name", () => {
    expect(formatAuthorPrefix(null, "sam.lee@example.com")).toBe(
      "[sam.lee <sam.lee@example.com>]: ",
    );
  });

  test("name without email", () => {
    expect(formatAuthorPrefix("Sam", null)).toBe("[Sam]: ");
  });

  test("returns empty when there is no author", () => {
    expect(formatAuthorPrefix(null, null)).toBe("");
    expect(formatAuthorPrefix(undefined, undefined)).toBe("");
    expect(formatAuthorPrefix("[]", "")).toBe("");
  });
});
