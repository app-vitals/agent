import { describe, expect, test } from "bun:test";
import { ADMIN_DOCS_BASE_URL } from "./admin-ui-info-tip.ts";
import {
  buildCronHelpLookup,
  CRON_HELP_MAX_SUMMARY_LENGTH,
  isValidCronHelp,
} from "./cron-help.ts";
import type { SpecialtyDefaultCron } from "./specialty-defaults.ts";

const cron = (
  name: string,
  help?: SpecialtyDefaultCron["help"],
): SpecialtyDefaultCron => ({
  name,
  schedule: "* * * * *",
  prompt: `/run ${name}`,
  ...(help ? { help } : {}),
});

const good = {
  summary: "Builds the selected task.",
  docsHref: `${ADMIN_DOCS_BASE_URL}widgets#build`,
};

describe("isValidCronHelp", () => {
  test("accepts a summary with a docs-site link", () => {
    expect(isValidCronHelp(good)).toBe(true);
  });

  test("rejects a blank or over-long summary", () => {
    expect(isValidCronHelp({ ...good, summary: "   " })).toBe(false);
    expect(
      isValidCronHelp({
        ...good,
        summary: "x".repeat(CRON_HELP_MAX_SUMMARY_LENGTH + 1),
      }),
    ).toBe(false);
    expect(
      isValidCronHelp({
        ...good,
        summary: "x".repeat(CRON_HELP_MAX_SUMMARY_LENGTH),
      }),
    ).toBe(true);
  });

  test("rejects a link outside the docs site", () => {
    expect(
      isValidCronHelp({ ...good, docsHref: "https://example.com/docs/x" }),
    ).toBe(false);
    expect(isValidCronHelp({ ...good, docsHref: "javascript:alert(1)" })).toBe(
      false,
    );
  });

  test("rejects values that are not help objects", () => {
    for (const value of [undefined, null, "text", 3, {}, { summary: "x" }]) {
      expect(isValidCronHelp(value)).toBe(false);
    }
    expect(isValidCronHelp({ summary: 1, docsHref: good.docsHref })).toBe(
      false,
    );
  });
});

describe("buildCronHelpLookup", () => {
  test("resolves a cron by exact name and trims the summary", () => {
    const lookup = buildCronHelpLookup({
      crons: [cron("build", { ...good, summary: "  Builds it.  " })],
    });
    expect(lookup("build")).toEqual({
      summary: "Builds it.",
      docsHref: good.docsHref,
    });
    expect(lookup("Build")).toBeUndefined();
  });

  test("returns nothing for crons without help or with invalid help", () => {
    const lookup = buildCronHelpLookup({
      crons: [
        cron("plain"),
        cron("blank", { ...good, summary: "" }),
        cron("offsite", { ...good, docsHref: "https://example.com/x" }),
      ],
    });
    expect(lookup("plain")).toBeUndefined();
    expect(lookup("blank")).toBeUndefined();
    expect(lookup("offsite")).toBeUndefined();
  });

  test("returns nothing for unknown names and prototype keys", () => {
    const lookup = buildCronHelpLookup({ crons: [cron("build", good)] });
    expect(lookup("no-such-cron")).toBeUndefined();
    expect(lookup("constructor")).toBeUndefined();
    expect(lookup("__proto__")).toBeUndefined();
  });

  test("is empty when the specialty supplies no defaults or no crons", () => {
    expect(buildCronHelpLookup(undefined)("build")).toBeUndefined();
    expect(buildCronHelpLookup({})("build")).toBeUndefined();
  });
});
