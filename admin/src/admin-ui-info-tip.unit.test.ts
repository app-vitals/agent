import { describe, expect, test } from "bun:test";
import { ADMIN_DOCS_BASE_URL, renderInfoTip } from "./admin-ui-info-tip.ts";

const base = {
  id: "tip-1",
  label: "Widgets",
  summary: "Explains widgets.",
  docsHref: `${ADMIN_DOCS_BASE_URL}widgets`,
};

describe("renderInfoTip", () => {
  test("renders a button with aria wiring and a tooltip popover", () => {
    const html = renderInfoTip(base);
    expect(html).toContain('<button type="button" class="info-tip-btn"');
    expect(html).toContain("ⓘ</button>");
    expect(html).toContain('aria-label="About Widgets"');
    expect(html).toContain('aria-describedby="tip-1"');
    expect(html).toContain('role="tooltip" id="tip-1"');
    expect(html).toContain("Explains widgets.");
  });

  test("link opens a new tab safely", () => {
    const html = renderInfoTip(base);
    expect(html).toContain(
      `<a href="https://shipwrightharness.com/docs/widgets" target="_blank" rel="noopener">Learn more →</a>`,
    );
  });

  test("activating the button does not trigger its container", () => {
    const html = renderInfoTip(base);
    expect(html).toContain("event.preventDefault()");
    expect(html).toContain("event.stopPropagation()");
  });

  test("escapes < \" ' in summary, label and id", () => {
    const html = renderInfoTip({
      ...base,
      id: `a"b`,
      label: `<b>"x"</b>'`,
      summary: `<script>alert("x")</script>'`,
    });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&quot;");
    expect(html).not.toContain(`id="a"b"`);
  });

  test("align end adds the leftward modifier; default does not", () => {
    expect(renderInfoTip({ ...base, align: "end" })).toContain(
      'class="info-tip info-tip-end"',
    );
    expect(renderInfoTip(base)).not.toContain("info-tip-end");
  });

  test("docs base constant is the product docs URL", () => {
    expect(ADMIN_DOCS_BASE_URL).toBe("https://shipwrightharness.com/docs/");
  });
});
