import { describe, expect, test } from "bun:test";
import { HELP_CATALOGUE } from "./admin-ui-help-catalogue.ts";
import { renderNewLocalAgentPage } from "./admin-ui-pages.ts";

const TYPES = [{ name: "coding", displayName: "Coding Agent" }];
const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("renderNewLocalAgentPage help tooltips", () => {
  const html = renderNewLocalAgentPage("Dan", TYPES);

  for (const id of Object.keys(HELP_CATALOGUE)) {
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
