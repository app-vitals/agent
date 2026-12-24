import { describe, expect, it } from "bun:test";
import { deriveThreadTitle } from "./thread-title.ts";

describe("deriveThreadTitle", () => {
  it("uses the first line, trimmed", () => {
    expect(deriveThreadTitle("  Hello there  \nsecond line")).toBe(
      "Hello there",
    );
  });
  it("skips leading blank lines and handles CRLF", () => {
    expect(deriveThreadTitle("\r\n  \r\nFirst real\r\nnext")).toBe(
      "First real",
    );
  });
  it("cuts to 80 characters", () => {
    expect(deriveThreadTitle("a".repeat(120))).toBe("a".repeat(80));
  });
  it("does not split a surrogate pair at the cut", () => {
    const out = deriveThreadTitle("😀".repeat(100)) as string;
    expect(Array.from(out)).toHaveLength(80);
  });
  it("returns null for an empty or whitespace body", () => {
    expect(deriveThreadTitle("")).toBeNull();
    expect(deriveThreadTitle(" \n\t\n")).toBeNull();
  });
});
