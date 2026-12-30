import { describe, expect, it } from "bun:test";
import {
  deriveAgentSetupSteps,
  renderAgentSetupPage,
} from "./admin-ui-pages.ts";

const APP = { appId: "1", slug: null, clientId: null, installationId: null };
const state = (
  env: Record<string, unknown>,
  hasApp = false,
  record: string[] = [],
) =>
  Object.fromEntries(
    deriveAgentSetupSteps("a1", env, hasApp ? APP : null, record).map((s) => [
      s.id,
      s.connected,
    ]),
  );

describe("deriveAgentSetupSteps", () => {
  it.each([
    [{}, false, [], false, false],
    [{}, false, ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"], true, false],
    // The runtime needs both Slack tokens, so one alone is not connected.
    [{}, false, ["SLACK_APP_TOKEN"], false, false],
    [{}, false, ["SLACK_BOT_TOKEN"], false, false],
    // A bundle-only SLACK_APP_TOKEN is ignored by the runtime, so not connected.
    [{ SLACK_APP_TOKEN: "x" }, false, [], false, false],
    [{}, true, [], false, true],
    // A bundle-only GH_TOKEN is ignored by the runtime, so not connected.
    [{ GH_TOKEN: "t" }, false, [], false, false],
    [{ GH_TOKEN: "t" }, true, [], false, true],
    [{}, false, ["GH_TOKEN"], false, true],
    [{}, true, ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"], true, true],
    [{}, false, ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "GH_TOKEN"], true, true],
  ])(
    "env %j app=%p record=%j -> slack=%p github=%p",
    (env, hasApp, record, slack, github) => {
      expect(state(env, hasApp, record)).toEqual({ slack, github });
    },
  );

  it("links each step to the agent's connections section", () => {
    for (const s of deriveAgentSetupSteps("a/1", {})) {
      expect(s.href).toBe("/admin/agents/a%2F1/connections");
    }
  });
});

describe("renderAgentSetupPage", () => {
  const agent = { id: "a1", name: "Bot <b>" };
  it("shows connect links and no done state when incomplete", () => {
    const html = renderAgentSetupPage(
      "u@x.com",
      agent,
      deriveAgentSetupSteps("a1", {}, null, ["GH_TOKEN"]),
    );
    expect(html).toContain("Slack: not connected");
    expect(html).toContain("GitHub: connected");
    expect(html).toContain('href="/admin/agents/a1/connections"');
    expect(html).not.toContain("All set");
    expect(html).toContain("Bot &lt;b&gt;");
  });
  it("shows all-done state linking to the agent page", () => {
    const html = renderAgentSetupPage(
      "u@x.com",
      agent,
      deriveAgentSetupSteps("a1", {}, null, [
        "SLACK_BOT_TOKEN",
        "SLACK_APP_TOKEN",
        "GH_TOKEN",
      ]),
    );
    expect(html).toContain("All set");
    expect(html).toContain('href="/admin/agents/a1"');
  });
});
