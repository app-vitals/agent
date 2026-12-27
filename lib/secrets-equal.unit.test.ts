import { describe, expect, test } from "bun:test";
import { secretsEqual } from "./secrets-equal.ts";

describe("secretsEqual", () => {
  test("equal strings match", () => {
    expect(secretsEqual("abc", "abc")).toBe(true);
  });
  test("different strings of same length differ", () => {
    expect(secretsEqual("abc", "abd")).toBe(false);
  });
  test("different lengths differ without throwing", () => {
    expect(secretsEqual("abc", "abcd")).toBe(false);
    expect(secretsEqual("", "abc")).toBe(false);
  });
});
