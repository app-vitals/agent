import { describe, expect, test } from "bun:test";
import { validateReturnTo } from "./admin-ui.ts";

describe("validateReturnTo", () => {
  test.each([
    "/",
    "/admin/agents",
    "/admin/agents?tab=settings&q=a%20b",
    "/admin/agents/abc#members",
    "/admin/agents?next=https://example.com/x",
  ])("keeps the relative path %p unchanged", (value) => {
    expect(validateReturnTo(value)).toBe(value);
  });

  test.each([
    undefined,
    null,
    "",
    "admin/agents",
    "https://example.com/",
    "//example.com/",
    "/\\example.com",
  ])("drops %p", (value) => {
    expect(validateReturnTo(value)).toBeUndefined();
  });

  const controlCodes = [
    ...Array.from({ length: 0x20 }, (_, i) => i),
    ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i),
  ];

  test.each(controlCodes)("drops a value holding control code %p", (code) => {
    const char = String.fromCharCode(code);
    expect(validateReturnTo(`/${char}/example.com`)).toBeUndefined();
    expect(validateReturnTo(`/admin/agents${char}`)).toBeUndefined();
  });
});
