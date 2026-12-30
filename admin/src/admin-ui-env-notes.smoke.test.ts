/**
 * admin/src/admin-ui-env-notes.smoke.test.ts
 * The Environment tab's per-row notes and "Set by connections" list, with and
 * without credential routes. In-process, no DB.
 */

import { describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";

const REAL_VALUE = "real-value-never-shown";

const ROUTE = {
  id: "route-1",
  agentId: AGENT_ID,
  name: "widgets",
  kind: "http",
  upstream: "https://api.example.com",
  credentialSource: "literal",
  hasLiteral: true,
  policy: { methods: ["GET"], paths: ["/**"] },
  enabled: true,
  urlEnvVar: "WIDGETS_URL",
  tokenEnvVar: "WIDGETS_TOKEN",
  createdAt: new Date("2024-01-01"),
  updatedAt: new Date("2024-01-01"),
};

async function environmentPage(routes: unknown[]): Promise<string> {
  const env = { SENTRY_DSN: REAL_VALUE, OPERATOR_DEFINED_VAR: REAL_VALUE };
  const base = makeMockDeps();
  const app = createAdminUIApp(
    makeMockDeps({
      agentEnvService: {
        ...base.agentEnvService,
        getByAgentId: async () => ({ env, secretKeys: [] }),
      } as never,
      agentCredentialRouteService: { list: async () => routes } as never,
    }),
  );
  const res = await app.request(`/admin/agents/${AGENT_ID}/environment`, {
    headers: { Cookie: `admin_session=${await makeSessionCookie()}` },
  });
  expect(res.status).toBe(200);
  return res.text();
}

function connectionCard(html: string): string {
  const start = html.indexOf('id="connection-env-vars"');
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</table>", start));
}

describe("environment tab variable notes", () => {
  it("notes the row the agent does not receive, with no warning block", async () => {
    const html = await environmentPage([]);
    expect(html).toContain('data-env-note="SENTRY_DSN"');
    expect(html).not.toContain('data-env-note="OPERATOR_DEFINED_VAR"');
    expect(html).not.toContain('id="env-visibility-notice"');
  });

  it("says when no connection sets a variable", async () => {
    const card = connectionCard(await environmentPage([]));
    expect(card).toContain("No connection sets a variable.");
  });

  it("lists a route's variables with placeholder and source", async () => {
    const html = await environmentPage([ROUTE]);
    const card = connectionCard(html);
    expect(card).toContain('data-connection-env="WIDGETS_URL"');
    expect(card).toContain("&lt;broker address&gt;/widgets");
    expect(card).toContain('data-connection-env="WIDGETS_TOKEN"');
    expect(card).toContain("broker-managed");
    expect(card).toContain("Route widgets");
    expect(card).not.toContain("<form");
    expect(html).not.toContain(REAL_VALUE);
  });
});
