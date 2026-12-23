/**
 * admin/src/admin-ui-audit-events-pages.unit.test.ts
 * Render tests for the admin Audit events page.
 */

import { describe, expect, test } from "bun:test";
import {
  ADMIN_AUDIT_EVENTS_PATH,
  renderAuditEventsPage,
} from "./admin-ui-audit-events-pages.ts";
import type { AuditEventRecord } from "./audit-events.ts";

const event: AuditEventRecord = {
  id: "ev1",
  createdAt: new Date("2026-03-04T05:06:07Z"),
  actorKind: "admin",
  actorName: "alice <script>",
  actorEmail: "alice@example.com",
  actorScope: "*",
  action: "agent.env.set",
  targetType: "agent",
  targetId: "agent-1",
  agentId: "agent-1",
  accountId: "acct-1",
  outcome: "success",
  statusCode: 200,
  ip: "10.0.0.1",
  forwardedFor: "203.0.113.9",
  userAgent: "UA/<b>1</b>",
  requestId: "req-123",
  detail: { note: "<img src=x onerror=alert(1)>", nested: { k: "</pre>" } },
};

function render(
  over: Partial<Parameters<typeof renderAuditEventsPage>[0]> = {},
) {
  return renderAuditEventsPage({
    userEmail: "admin@example.com",
    events: [event],
    filters: {},
    nextCursor: null,
    ...over,
  });
}

describe("renderAuditEventsPage", () => {
  test("renders the columns for a row", () => {
    const html = render();
    for (const col of [
      "Time",
      "Actor",
      "Action",
      "Target",
      "Outcome",
      "IP",
      "Request ID",
    ]) {
      expect(html).toContain(`<th>${col}`);
    }
    expect(html).toContain("2026-03-04 05:06:07");
    expect(html).toContain("agent.env.set");
    expect(html).toContain("agent-1");
    expect(html).toContain("10.0.0.1");
    expect(html).toContain("req-123");
    expect(html).toContain("success");
  });

  test("escapes every stored value, including the detail JSON", () => {
    const html = render();
    expect(html).not.toContain("alice <script>");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<b>1</b>");
    expect(html).not.toContain('"</pre>"');
    expect(html).toContain("alice &lt;script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;/pre&gt;");
  });

  test("escapes filter values echoed into the form", () => {
    const html = render({ filters: { actorName: '"><script>x</script>' } });
    expect(html).not.toContain("<script>x</script>");
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
  });

  test("shows an empty state and an escaped error", () => {
    const html = render({ events: [], error: "bad <cursor>" });
    expect(html).toContain("No audit events");
    expect(html).toContain("bad &lt;cursor&gt;");
  });

  test("renders a next link carrying filters and cursor only when paged", () => {
    expect(render()).not.toContain("Older");
    const html = render({
      nextCursor: "cur&sor",
      filters: { outcome: "denied", action: "a b" },
    });
    expect(html).toContain("Older");
    expect(html).toContain(
      `${ADMIN_AUDIT_EVENTS_PATH}?action=a+b&amp;outcome=denied&amp;cursor=cur%26sor`,
    );
  });

  test("nav lists the page for an admin", () => {
    expect(render()).toContain(`href="${ADMIN_AUDIT_EVENTS_PATH}"`);
  });
});
