import { describe, expect, test } from "bun:test";
import { renderNewLocalAgentPage } from "./admin-ui-pages.ts";

const NEW_AGENT_HELP_IDS = [
  "specialty",
  "runtime",
  "review-author-allowlist",
  "patch-author-allowlist",
  "github-pat-vs-app",
  "github-app-id",
  "github-installation-id",
  "restrict-slack-to-members",
];
const TYPES = [{ name: "coding", displayName: "Coding Agent" }];
const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("renderNewLocalAgentPage help tooltips", () => {
  const html = renderNewLocalAgentPage("Dan", TYPES);

  for (const id of NEW_AGENT_HELP_IDS) {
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
