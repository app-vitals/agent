/**
 * admin/src/test-support/secret-sentinel.ts
 * CFGUX-12.3: the shared secret-sentinel helper. A test plants a unique
 * credential value, drives the code through every path that could leak it,
 * keeps every output it sees in a collector (API responses, rendered pages,
 * audit events, log lines, captured errors) and asserts none of them carries
 * the value or an encoded form of it. Reuse it for any later kind that holds
 * secrets.
 *
 * A failure names the output and the form that leaked, never the value.
 */

import { expect, spyOn } from "bun:test";

/** A distinctive value with characters that change under URL and form encoding. */
export function makeSentinel(label: string): string {
  const tail = Math.random().toString(16).slice(2, 8);
  return `sentinel ${label}&k=v/${tail}`;
}

/**
 * The raw value and its encoded forms: base64 at each of the three byte
 * alignments (a value embedded in a longer string encodes differently),
 * base64url, URL-encoded (component and form), JSON-escaped and HTML-escaped
 * (named, decimal and hex entities).
 */
export function sentinelForms(value: string): Array<[string, string]> {
  const forms: Array<[string, string]> = [["raw", value]];
  const b64 = (offset: number) => {
    const full = Buffer.from("x".repeat(offset) + value).toString("base64");
    const start = [0, 2, 3][offset] ?? 0;
    // The tail chars that also carry bits of whatever byte follows the value
    // (plus the padding): one trailing byte leaves "XY==" where Y holds four
    // bits of the next byte, two leave "XYZ=" where Z holds two.
    const unstable = [0, 3, 2][(offset + value.length) % 3] ?? 0;
    return full.slice(start, unstable === 0 ? undefined : -unstable);
  };
  for (const offset of [0, 1, 2]) {
    const s = b64(offset).replace(/=+$/, "");
    forms.push([`base64+${offset}`, s]);
    forms.push([
      `base64url+${offset}`,
      s.replaceAll("+", "-").replaceAll("/", "_"),
    ]);
  }
  forms.push(["url-encoded", encodeURIComponent(value)]);
  forms.push([
    "form-encoded",
    new URLSearchParams({ v: value }).toString().slice(2),
  ]);
  forms.push(["json-escaped", JSON.stringify(value).slice(1, -1)]);
  // HTML-escaped, as every admin page renders values: named entities and the
  // decimal/hex numeric forms of each escaped character.
  const html = (map: Record<string, string>) =>
    value.replace(/[&<>"']/g, (ch) => map[ch] ?? ch);
  forms.push([
    "html-escaped",
    html({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }),
  ]);
  forms.push([
    "html-decimal",
    html({
      "&": "&#38;",
      "<": "&#60;",
      ">": "&#62;",
      '"': "&#34;",
      "'": "&#39;",
    }),
  ]);
  forms.push([
    "html-hex",
    html({
      "&": "&#x26;",
      "<": "&#x3c;",
      ">": "&#x3e;",
      '"': "&#x22;",
      "'": "&#x27;",
    }),
  ]);
  // Drop empty and duplicate forms (a value with no special characters
  // encodes to itself).
  const seen = new Set<string>();
  return forms.filter(([, f]) => {
    if (f === "" || seen.has(f)) return false;
    seen.add(f);
    return true;
  });
}

export interface SentinelLeak {
  /** The captured output that carried it. */
  label: string;
  /** Which form matched ("raw", "base64+0", "url-encoded", ...). */
  form: string;
  /** Index into the sentinels array, never the value. */
  sentinel: number;
}

/** Every (output, form) pair of `captured` that carries one of `sentinels`. */
export function findSentinelLeaks(
  captured: ReadonlyArray<{ label: string; text: string }>,
  sentinels: readonly string[],
): SentinelLeak[] {
  const leaks: SentinelLeak[] = [];
  sentinels.forEach((value, sentinel) => {
    const forms = sentinelForms(value);
    for (const { label, text } of captured) {
      for (const [form, needle] of forms) {
        if (text.includes(needle)) leaks.push({ label, form, sentinel });
      }
    }
  });
  return leaks;
}

function errorText(e: unknown): string {
  if (e instanceof Error) {
    let extra = "";
    try {
      extra = JSON.stringify(e);
    } catch {
      extra = "";
    }
    return `${e.message}\n${e.stack ?? ""}\n${extra}`;
  }
  return typeof e === "string" ? e : JSON.stringify(e);
}

/** Collects every output a sweep sees; `assertClean` searches all of it. */
export class SentinelCollector {
  readonly captured: Array<{ label: string; text: string }> = [];

  keep(label: string, text: string): void {
    this.captured.push({ label, text });
  }

  keepError(label: string, err: unknown): void {
    this.keep(label, errorText(err));
  }

  /** Records every console line until the returned function restores it. */
  captureConsole(): () => void {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (level) =>
        spyOn(console, level).mockImplementation((...args: unknown[]) => {
          this.keep(
            `console.${level}`,
            args
              .map((a) =>
                a instanceof Error
                  ? errorText(a)
                  : typeof a === "string"
                    ? a
                    : JSON.stringify(a),
              )
              .join(" "),
          );
        }),
    );
    return () => {
      for (const spy of spies) spy.mockRestore();
    };
  }

  /** Fails, naming each leaking output and form, when a sentinel is found. */
  assertClean(sentinels: readonly string[]): void {
    expect(this.captured.length).toBeGreaterThan(0);
    const leaks = findSentinelLeaks(this.captured, sentinels).map(
      (l) => `${l.label} [${l.form}] sentinel#${l.sentinel}`,
    );
    expect(leaks).toEqual([]);
  }
}
