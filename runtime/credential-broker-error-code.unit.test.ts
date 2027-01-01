import { describe, expect, it } from "bun:test";
import { safeErrorCode } from "./credential-broker-error-code.ts";
import { createRedactor } from "./credential-broker-redact.ts";

const SECRET = "unit-fake-error-code-secret-7c1d";
const redact = (s: string) => createRedactor([SECRET]).text(s);
const coded = (code: unknown, name = "Error") =>
  Object.assign(new Error("message is never read"), { code, name });

describe("safeErrorCode", () => {
  it("returns the string code", () => {
    expect(safeErrorCode(coded("ECONNRESET"), redact)).toBe("ECONNRESET");
  });

  it("falls back to the name without a string code", () => {
    expect(safeErrorCode(new TypeError("x"), redact)).toBe("TypeError");
    expect(safeErrorCode(new DOMException("x", "TimeoutError"), redact)).toBe(
      "TimeoutError",
    );
  });

  it("tries the name when the code is not a short token", () => {
    for (const code of ["has space", "a".repeat(65), "", "a/b"]) {
      expect(safeErrorCode(coded(code, "TypeError"), redact)).toBe("TypeError");
    }
  });

  it("never returns a credential, as code or name", () => {
    expect(safeErrorCode(coded(SECRET, "TypeError"), redact)).toBe("TypeError");
    expect(safeErrorCode(coded(SECRET, SECRET), redact)).toBeUndefined();
    expect(safeErrorCode(coded(`E_${SECRET}`, SECRET), redact)).toBeUndefined();
  });

  it("returns undefined, without throwing, for other thrown values", () => {
    const hostile = {
      get code(): string {
        throw new Error("no");
      },
      get name(): string {
        throw new Error("no");
      },
    };
    for (const value of ["boom", null, undefined, 7, {}, hostile]) {
      expect(safeErrorCode(value, redact)).toBeUndefined();
    }
  });

  it("returns undefined when the redactor throws", () => {
    expect(
      safeErrorCode(coded("ECONNRESET"), () => {
        throw new Error("no");
      }),
    ).toBeUndefined();
  });
});
