/**
 * admin/src/page-help.unit.test.ts
 * collectPageHelp and renderPageHelpTip (page-help.ts).
 */

import { describe, expect, test } from "bun:test";
import {
  collectPageHelp,
  PAGE_HELP_SLOTS,
  type PageHelp,
  type PageHelpSlot,
  renderPageHelpTip,
} from "./page-help.ts";

const DOCS = "https://shipwrightharness.com/docs/widgets#";
const help = (slot: string): PageHelp => ({
  summary: `About ${slot}.`,
  docsHref: `${DOCS}${slot}`,
});

describe("collectPageHelp", () => {
  test("no sources resolves nothing", () => {
    const lookup = collectPageHelp([]);
    for (const slot of PAGE_HELP_SLOTS) expect(lookup(slot)).toBeUndefined();
  });

  test("a source without the hook is skipped", () => {
    const lookup = collectPageHelp([{}, { pageHelp: help }]);
    expect(lookup("settings")).toEqual(help("settings"));
  });

  test("the first source with a valid entry wins, per slot", () => {
    const first = {
      pageHelp: (slot: PageHelpSlot) =>
        slot === "new-agent"
          ? { summary: "First.", docsHref: `${DOCS}a` }
          : undefined,
    };
    const lookup = collectPageHelp([first, { pageHelp: help }]);
    expect(lookup("new-agent")?.summary).toBe("First.");
    expect(lookup("agent-detail")).toEqual(help("agent-detail"));
  });

  test("the summary is trimmed", () => {
    const lookup = collectPageHelp([
      { pageHelp: () => ({ summary: "  Padded.  ", docsHref: `${DOCS}p` }) },
    ]);
    expect(lookup("settings")?.summary).toBe("Padded.");
  });

  test.each([
    ["an empty summary", { summary: "   ", docsHref: `${DOCS}x` }],
    [
      "an over-long summary",
      { summary: "x".repeat(281), docsHref: `${DOCS}x` },
    ],
    [
      "a link outside the docs site",
      { summary: "Fine.", docsHref: "https://example.com/docs/x" },
    ],
    ["a non-object", "nope" as unknown as PageHelp],
  ])("%s is dropped and the next source is used", (_name, bad) => {
    const lookup = collectPageHelp([
      { pageHelp: () => bad as PageHelp },
      { pageHelp: help },
    ]);
    expect(lookup("settings")).toEqual(help("settings"));
  });

  test("a throwing hook is skipped", () => {
    const lookup = collectPageHelp([
      {
        pageHelp: () => {
          throw new Error("boom");
        },
      },
      { pageHelp: help },
    ]);
    expect(lookup("agent-detail")).toEqual(help("agent-detail"));
  });

  test("hooks are resolved once, not per lookup", () => {
    let calls = 0;
    const lookup = collectPageHelp([
      {
        pageHelp: (slot) => {
          calls++;
          return help(slot);
        },
      },
    ]);
    const before = calls;
    lookup("settings");
    lookup("settings");
    expect(calls).toBe(before);
    expect(before).toBe(PAGE_HELP_SLOTS.length);
  });
});

describe("renderPageHelpTip", () => {
  test("no help renders nothing", () => {
    expect(renderPageHelpTip(undefined, "settings", "Settings")).toBe("");
  });

  test("renders the shared tooltip with an escaped summary and the docs link", () => {
    const html = renderPageHelpTip(
      { summary: "Lists <every> page.", docsHref: `${DOCS}settings` },
      "settings",
      "Settings",
    );
    expect(html).toContain('id="page-help-settings"');
    expect(html).toContain('aria-label="About Settings"');
    expect(html).toContain("Lists &lt;every&gt; page.");
    expect(html).toContain(
      `<a href="${DOCS}settings" target="_blank" rel="noopener">Learn more →</a>`,
    );
  });
});
