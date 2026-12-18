/**
 * admin/src/test-support/secret-sentinel.unit.test.ts
 * CFGUX-12.3: the sentinel helper finds a planted value in its raw and
 * encoded forms and stays quiet on clean output.
 */

import { describe, expect, it } from "bun:test";
import { escapeHtml } from "../admin-ui-styles.ts";
import {
  findSentinelLeaks,
  makeSentinel,
  SentinelCollector,
  sentinelForms,
} from "./secret-sentinel.ts";

const S = makeSentinel("unit");
const hit = (text: string) =>
  findSentinelLeaks([{ label: "out", text }], [S]).map((l) => l.form);

describe("secret sentinel helper", () => {
  it("makes distinct sentinels that change under encoding", () => {
    expect(makeSentinel("a")).not.toBe(makeSentinel("a"));
    expect(encodeURIComponent(S)).not.toBe(S);
    expect(sentinelForms(S).length).toBeGreaterThan(5);
  });

  it("finds the raw value and each encoded form", () => {
    expect(hit(`x ${S} y`)).toContain("raw");
    expect(hit(`Authorization: Basic ${btoa(S)}`)).toContain("base64+0");
    expect(hit(`?q=${encodeURIComponent(S)}`)).toContain("url-encoded");
    expect(
      hit(`q=${new URLSearchParams({ v: S }).toString().slice(2)}`),
    ).toContain("form-encoded");
    expect(hit(JSON.stringify({ v: S }))).toContain("raw");
  });

  it("finds base64 of the value embedded after a prefix", () => {
    for (const prefix of ["", "a", "ab", "abc", "Bearer "]) {
      const enc = Buffer.from(`${prefix}${S}`).toString("base64");
      expect(hit(enc)).not.toEqual([]);
    }
  });

  it("finds base64 of the value followed by more bytes at every alignment", () => {
    for (const prefix of ["", "a", "ab"]) {
      for (const suffix of ['"}', "x", "\n\u00ff"]) {
        const enc = Buffer.from(`${prefix}${S}${suffix}`).toString("base64");
        expect(hit(enc)).not.toEqual([]);
      }
    }
    const header = JSON.stringify({ Authorization: S });
    expect(hit(Buffer.from(header).toString("base64"))).not.toEqual([]);
  });

  it("finds the HTML-escaped value as admin pages render it", () => {
    expect(S).toContain("&");
    expect(hit(`<input value="${escapeHtml(S)}">`)).toContain("html-escaped");
    expect(hit(`<p>${S.replaceAll("&", "&#38;")}</p>`)).toContain(
      "html-decimal",
    );
    expect(hit(`<p>${S.replaceAll("&", "&#x26;")}</p>`)).toContain("html-hex");
  });

  it("stays quiet on clean output and never names the value", () => {
    expect(hit("nothing to see")).toEqual([]);
    const c = new SentinelCollector();
    c.keep("page", `<p>${S}</p>`);
    let message = "";
    try {
      c.assertClean([S]);
    } catch (e) {
      message = String((e as Error).message);
    }
    expect(message).toContain("page [raw]");
    expect(message).not.toContain(S);
  });
});
