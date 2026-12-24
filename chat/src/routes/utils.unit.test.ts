/**
 * chat/src/routes/utils.unit.test.ts
 * Unit tests for shared route helpers.
 */

import { describe, expect, it } from "bun:test";
import {
  DEFAULT_MAX_MESSAGE_CHARS,
  parseIntParam,
  requestAuthor,
  resolveMaxMessageChars,
  toApiMessage,
} from "./utils.ts";

describe("parseIntParam", () => {
  it("returns the default when undefined", () => {
    expect(parseIntParam(undefined, 50)).toBe(50);
  });

  it("returns the default for non-numeric input", () => {
    expect(parseIntParam("abc", 50)).toBe(50);
    expect(parseIntParam("", 50)).toBe(50);
  });

  it("returns the default for negative input", () => {
    expect(parseIntParam("-1", 50)).toBe(50);
  });

  it("returns zero for zero", () => {
    expect(parseIntParam("0", 50)).toBe(0);
  });

  it("parses a valid integer", () => {
    expect(parseIntParam("25", 50)).toBe(25);
  });

  it("parses the leading digits of a partial value like 12abc", () => {
    expect(parseIntParam("12abc", 50)).toBe(12);
  });
});

describe("toApiMessage", () => {
  it("strips attachmentBytes and keeps other fields", () => {
    const msg = {
      id: "m1",
      content: "hi",
      attachmentBytes: new Uint8Array([1, 2, 3]),
    };
    const out = toApiMessage(msg);
    expect("attachmentBytes" in out).toBe(false);
    expect(out).toEqual({ id: "m1", content: "hi" });
  });

  it("is a no-op when attachmentBytes is absent", () => {
    const msg = { id: "m2", content: "yo" };
    expect(toApiMessage(msg)).toEqual(msg);
  });

  it("does not mutate the input", () => {
    const msg = { id: "m3", attachmentBytes: new Uint8Array([9]) };
    toApiMessage(msg);
    expect(msg.attachmentBytes).toBeDefined();
  });
});

describe("resolveMaxMessageChars", () => {
  it("defaults when unset or not a positive integer", () => {
    for (const raw of [undefined, "", "abc", "0", "-5", "1.5"]) {
      expect(resolveMaxMessageChars(raw)).toBe(DEFAULT_MAX_MESSAGE_CHARS);
    }
  });
  it("uses a positive integer", () => {
    expect(resolveMaxMessageChars("1200")).toBe(1200);
  });
});

describe("requestAuthor", () => {
  it("scopes an agent token to agent:<id>", () => {
    expect(requestAuthor("agent-1", undefined)).toBe("agent:agent-1");
  });
  it("ignores authorEmail for an agent token", () => {
    expect(requestAuthor("agent-1", "sam@example.com")).toBe("agent:agent-1");
  });
  it("gives distinct authors to distinct agents", () => {
    expect(requestAuthor("agent-1", undefined)).not.toBe(
      requestAuthor("agent-2", undefined),
    );
  });
  it("uses the acting email for an admin token", () => {
    expect(requestAuthor(null, "sam@example.com")).toBe("sam@example.com");
  });
  it("falls back to admin for an admin token with no email", () => {
    expect(requestAuthor(null, undefined)).toBe("admin");
  });
});
