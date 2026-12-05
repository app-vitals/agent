import { describe, expect, it } from "bun:test";
import {
  deriveAgentSetupSteps,
  renderAgentSetupPage,
} from "./admin-ui-pages.ts";

const APP = { appId: "1", slug: null, clientId: null, installationId: null };
const state = (env: Record<string, unknown>, hasApp = false) =>
  Object.fromEntries(
    deriveAgentSetupSteps("a1", env, hasApp ? APP : null).map((s) => [
      s.id,
      s.connected,
    ]),
  );

describe("deriveAgentSetupSteps", () => {
  it.each([
    [{}, false, false, false],
    [{ SLACK_APP_TOKEN: "x" }, false, true, false],
    [{}, true, false, true],
    [{ GH_TOKEN: "t" }, false, false, true],
    [{ GH_TOKEN: "t" }, true, false, true],
    [{ SLACK_APP_TOKEN: "x" }, true, true, true],
    [{ SLACK_APP_TOKEN: "x", GH_TOKEN: "t" }, false, true, true],
  ])("env %j app=%p -> slack=%p github=%p", (env, hasApp, slack, github) => {
    expect(state(env, hasApp)).toEqual({ slack, github });
  });

  it("links each step to the agent's access section", () => {
    for (const s of deriveAgentSetupSteps("a/1", {})) {
      expect(s.href).toBe("/admin/agents/a%2F1/access");
    }
  });
});

describe("renderAgentSetupPage", () => {
  const agent = { id: "a1", name: "Bot <b>" };
  it("shows connect links and no done state when incomplete", () => {
    const html = renderAgentSetupPage(
      "u@x.com",
      agent,
      deriveAgentSetupSteps("a1", { GH_TOKEN: "t" }),
    );
    expect(html).toContain("Slack: not connected");
    expect(html).toContain("GitHub: connected");
    expect(html).toContain('href="/admin/agents/a1/access"');
    expect(html).not.toContain("All set");
    expect(html).toContain("Bot &lt;b&gt;");
  });
  it("shows all-done state linking to the agent page", () => {
    const html = renderAgentSetupPage(
      "u@x.com",
      agent,
      deriveAgentSetupSteps("a1", { SLACK_APP_TOKEN: "x", GH_TOKEN: "t" }),
    );
    expect(html).toContain("All set");
    expect(html).toContain('href="/admin/agents/a1"');
  });
});
