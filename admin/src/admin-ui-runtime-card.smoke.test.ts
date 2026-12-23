/**
 * admin/src/admin-ui-runtime-card.smoke.test.ts
 * The agent detail Runtime card is driven by the per-runtime field table:
 * each runtime shows its own group, the selector toggles the other, secrets
 * never appear in clear, and Anthropic federation hides the Claude credentials.
 * In-process, no DB.
 */

import { describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";

async function integrationsPage(
  env: Record<string, string>,
  secretKeys: string[],
  federation = false,
): Promise<string> {
  const app = createAdminUIApp({
    ...makeMockDeps({
      agentEnvService: {
        getByAgentId: async () => ({ env, secretKeys }),
        getConfigBundle: async () => null,
      } as never,
    }),
    anthropicFederationEnabled: federation,
  });
  const res = await app.request(`/admin/agents/${AGENT_ID}/integrations`, {
    headers: { Cookie: `admin_session=${await makeSessionCookie()}` },
  });
  expect(res.status).toBe(200);
  return res.text();
}

describe("agent detail Runtime card", () => {
  it("claude agent: shows the Claude group, hides Codex, masks credentials", async () => {
    const html = await integrationsPage(
      {
        ANTHROPIC_MODEL: "model-a",
        ANTHROPIC_API_KEY: "***",
        CLAUDE_CODE_OAUTH_TOKEN: "***",
      },
      ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
    );
    expect(html).toContain('data-runtime-group="claude" style="display:"');
    expect(html).toContain('data-runtime-group="codex" style="display:none"');
    expect(html).toMatch(/id="agent-claude-model"[^>]*value="model-a"/);
    expect(html).toContain("Set — enter a new value to replace");
    expect(html).not.toMatch(/id="agent-claude-api-key"[^>]*value="/);
    expect(html).not.toMatch(/id="agent-claude-oauth-token"[^>]*value="/);
    expect(html).toContain('id="agent-claude-fallback-model"');
    expect(html).toContain('id="agent-claude-effort"');
  });

  it("codex agent: shows the Codex group and tucks Claude away", async () => {
    const html = await integrationsPage(
      {
        SHIPWRIGHT_AGENT_RUNTIME: "codex",
        CODEX_MODEL: "codex-model-x",
        CODEX_API_KEY: "***",
      },
      ["CODEX_API_KEY"],
    );
    expect(html).toContain('data-runtime-group="codex" style="display:"');
    expect(html).toContain('data-runtime-group="claude" style="display:none"');
    expect(html).toMatch(/id="agent-codex-model"[^>]*value="codex-model-x"/);
    expect(html).not.toMatch(/id="agent-codex-api-key"[^>]*value="/);
    // The selector toggles groups for both selected values.
    expect(html).toMatch(
      /id="agent-runtime-select"[^>]*onchange="[^"]*data-runtime-group/,
    );
    expect(html).toContain('<option value="claude">');
    expect(html).toContain('<option value="codex" selected>');
  });

  it("federation hides the Claude credential fields but keeps the rest", async () => {
    const html = await integrationsPage({}, [], true);
    expect(html).toContain('id="agent-claude-model"');
    expect(html).not.toContain('id="agent-claude-api-key"');
    expect(html).not.toContain('id="agent-claude-oauth-token"');
  });
});
