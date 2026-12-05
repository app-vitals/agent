import { describe, expect, test } from "bun:test";
import { HELP_CATALOGUE, type HelpId } from "./admin-ui-help-catalogue.ts";
import { renderNewLocalAgentPage } from "./admin-ui-pages.ts";

const TYPES = [{ name: "coding", displayName: "Coding Agent" }];
/** Ids shown on the new-agent form; other ids belong to settings pages. */
const NEW_AGENT_IDS: HelpId[] = [
  "specialty",
  "runtime",
  "review-author-allowlist",
  "patch-author-allowlist",
  "github-pat-vs-app",
  "github-app-id",
  "github-installation-id",
];
const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("renderNewLocalAgentPage help tooltips", () => {
  const html = renderNewLocalAgentPage("Dan", TYPES);

  for (const id of NEW_AGENT_IDS.filter((i) => i in HELP_CATALOGUE)) {
    test(`renders help-${id} exactly once`, () => {
      expect(count(html, `id="help-${id}"`)).toBe(1);
    });
  }

  test("selfServe omits the specialty tip but keeps the rest", () => {
    const ss = renderNewLocalAgentPage("Dan", TYPES, {
      selfServe: { remaining: 1, max: 3 },
    });
    expect(count(ss, 'id="help-specialty"')).toBe(0);
    expect(count(ss, 'id="help-runtime"')).toBe(1);
    expect(count(ss, 'id="help-github-app-id"')).toBe(1);
  });
});
