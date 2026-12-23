import { describe, expect, it } from "bun:test";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { BadRequestError } from "./errors.ts";

describe("cursor", () => {
  it("round-trips a timestamp and id", () => {
    const at = new Date("2026-01-02T03:04:05.678Z");
    const decoded = decodeCursor(encodeCursor(at, "abc"));
    expect(decoded.at?.toISOString()).toBe(at.toISOString());
    expect(decoded.id).toBe("abc");
  });

  it("round-trips a null timestamp", () => {
    expect(decodeCursor(encodeCursor(null, "abc"))).toEqual({
      at: null,
      id: "abc",
    });
  });

  it("is opaque base64url", () => {
    expect(encodeCursor(new Date(0), "x")).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("rejects garbage", () => {
    expect(() => decodeCursor("!!!")).toThrow(BadRequestError);
    expect(() =>
      decodeCursor(Buffer.from('{"t":"nope","id":"a"}').toString("base64url")),
    ).toThrow(BadRequestError);
    expect(() =>
      decodeCursor(Buffer.from('{"t":null}').toString("base64url")),
    ).toThrow(BadRequestError);
  });
});
