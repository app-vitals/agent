import { describe, expect, test } from "bun:test";
import { errorMessage } from "./error-message.ts";

describe("errorMessage", () => {
  test("returns the message of an Error", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
  });

  test("returns the message of an Error subclass, without its name", () => {
    expect(errorMessage(new TypeError("bad type"))).toBe("bad type");
  });

  test("returns a string as is", () => {
    expect(errorMessage("plain text")).toBe("plain text");
  });

  test("stringifies null", () => {
    expect(errorMessage(null)).toBe("null");
  });

  test("stringifies undefined", () => {
    expect(errorMessage(undefined)).toBe("undefined");
  });

  test("stringifies an object with String()", () => {
    expect(errorMessage({ message: "ignored" })).toBe("[object Object]");
  });
});
