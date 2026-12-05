import { describe, expect, test } from "bun:test";
import { renderUncoveredBadge } from "./admin-ui-installation-repos-pages.ts";
import { managedByBadge } from "./admin-ui-templates-pages.ts";

describe("removed badge titles", () => {
  test("uncovered badge has no title", () => {
    expect(renderUncoveredBadge()).not.toContain("title=");
  });
  test("helm badge has no title", () => {
    expect(managedByBadge({ managedBy: "helm" })).not.toContain("title=");
  });
});
