import { describe, expect, test } from "bun:test";
import {
  getHelpEntry,
  HELP_CATALOGUE,
  helpDocsHref,
  renderHelpTip,
} from "./admin-ui-help-catalogue.ts";
import { ADMIN_DOCS_BASE_URL } from "./admin-ui-info-tip.ts";

const ids = Object.keys(HELP_CATALOGUE);

describe("help catalogue", () => {
  test("has the expected ids", () => {
    expect(ids.sort()).toEqual(
      [
        "github-app-id",
        "cron-system-vs-custom",
        "cron-schedule",
        "cron-precheck",
        "cron-target",
        "template-following-detached",
        "template-row-source",
        "agent-policy",
        "task-store-tokens",
        "owner-identities",
        "tools-pattern",
        "plugins",
        "marketplace-ref",
        "marketplace-origin",
        "sync-manifest",
        "repo-user-push",
        "repo-uncovered",
        "template-managed-by",
        "github-installation-id",
        "github-pat-vs-app",
        "patch-author-allowlist",
        "review-author-allowlist",
        "runtime",
        "specialty",
      ].sort(),
    );
  });

  test("every entry is well-formed", () => {
    for (const id of ids) {
      const entry = getHelpEntry(id);
      expect(entry).toBeDefined();
      expect(entry?.summary.length).toBeGreaterThan(0);
      expect(entry?.summary.length).toBeLessThanOrEqual(280);
      expect(entry?.anchor).toBe(id);
      expect(helpDocsHref(entry as NonNullable<typeof entry>)).toBe(
        `${ADMIN_DOCS_BASE_URL}admin-console-glossary#${id}`,
      );
    }
  });

  test("unknown and prototype ids return undefined", () => {
    for (const id of ["nope", "__proto__", "constructor", "toString", ""]) {
      expect(getHelpEntry(id)).toBeUndefined();
      expect(renderHelpTip(id, "X")).toBe("");
    }
  });

  test("renderHelpTip renders popover id, link and align", () => {
    const html = renderHelpTip("runtime", "Runtime", "end");
    expect(html).toContain('id="help-runtime"');
    expect(html).toContain('aria-label="About Runtime"');
    expect(html).toContain("info-tip-end");
    expect(html).toContain(
      `href="${ADMIN_DOCS_BASE_URL}admin-console-glossary#runtime"`,
    );
  });

  test("template-managed-by warns only about badged items", () => {
    const summary = HELP_CATALOGUE["template-managed-by"].summary;
    expect(summary).toContain("an item with this badge");
    expect(summary).toContain("Items without the badge are not affected.");
  });
});
