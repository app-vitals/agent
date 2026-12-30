/**
 * admin/src/slack-provisioning-client.unit.test.ts
 * Unit tests for buildAgentManifest and the app id lookup (fake fetch). No I/O,
 * no network.
 */

import { describe, expect, it } from "bun:test";
import {
  buildAgentManifest,
  HttpSlackProvisioningClient,
} from "./slack-provisioning-client.ts";

const NAME = "test-agent";
const REDIRECT = "https://shipwright.example.com/admin/provision/complete";

describe("buildAgentManifest", () => {
  describe("buildAgentManifest without redirectUri (unit)", () => {
    const manifest = buildAgentManifest(NAME);

    it("sets socket_mode_enabled: true", () => {
      expect(manifest.settings?.socket_mode_enabled).toBe(true);
    });

    it("includes required bot events", () => {
      const events = manifest.settings?.event_subscriptions?.bot_events ?? [];
      expect(events).toContain("message.im");
      expect(events).toContain("message.channels");
      expect(events).toContain("message.groups");
      expect(events).toContain("app_mention");
      expect(events).toContain("reaction_added");
      // AGS-1.1: Slack's native Stop/session-cancellation event for the
      // Agent Sessions API — without this subscription the agent has no way
      // to know when Slack has externally halted a stream (confirmed via
      // repeated missing_agent_session_stopped_event_subscription log lines).
      expect(events).toContain("agent_session_stopped");
    });

    it("includes agent_view", () => {
      expect(manifest.features?.agent_view).toBeDefined();
      expect(manifest.features?.agent_view?.agent_description).toContain(NAME);
    });

    it("sets always_online: true", () => {
      expect(manifest.features?.bot_user?.always_online).toBe(true);
    });

    it("includes required scopes", () => {
      const scopes = manifest.oauth_config?.scopes.bot ?? [];
      expect(scopes).toContain("assistant:write");
      expect(scopes).toContain("app_mentions:read");
      expect(scopes).toContain("im:history");
      expect(scopes).toContain("mpim:history");
      expect(scopes).toContain("channels:history");
      expect(scopes).toContain("groups:history");
      expect(scopes).toContain("chat:write");
      expect(scopes).toContain("users:read.email");
    });

    it("omits redirect_urls when no redirectUri provided", () => {
      expect(manifest.oauth_config?.redirect_urls).toBeUndefined();
    });

    it("uses agent name in display_information", () => {
      expect(manifest.display_information.name).toBe(NAME);
      expect(manifest.display_information.description).toContain(NAME);
    });
  });

  describe("provisioning (with redirectUri)", () => {
    const manifest = buildAgentManifest(NAME, REDIRECT);

    it("sets redirect_urls to the provided URI", () => {
      expect(manifest.oauth_config?.redirect_urls).toEqual([REDIRECT]);
    });

    it("still sets socket_mode_enabled: true", () => {
      expect(manifest.settings?.socket_mode_enabled).toBe(true);
    });

    it("still includes agent_view", () => {
      expect(manifest.features?.agent_view).toBeDefined();
    });
  });
});

describe("HttpSlackProvisioningClient — app id lookup", () => {
  /** Answers each Slack method with its own body, recording the URLs asked. */
  const client = (bodies: Record<string, unknown>, urls: string[] = []) =>
    new HttpSlackProvisioningClient({
      apiBase: "https://slack.example/api",
      fetchFn: (async (url: string | URL | Request) => {
        urls.push(String(url));
        const method = new URL(String(url)).pathname.split("/").pop() ?? "";
        return new Response(JSON.stringify(bodies[method]));
      }) as unknown as typeof fetch,
    });
  const authOk = { ok: true, user_id: "U1", bot_id: "B1" };

  it("looks up the bot id, then its app id", async () => {
    const urls: string[] = [];
    const appId = await client(
      {
        "auth.test": authOk,
        "bots.info": { ok: true, bot: { app_id: "A1B2" } },
      },
      urls,
    ).getBotAppId("xoxb-made-up");
    expect(appId).toBe("A1B2");
    expect(urls).toEqual([
      "https://slack.example/api/auth.test",
      "https://slack.example/api/bots.info?bot=B1",
    ]);
  });

  it("fails when auth.test returns no bot id", async () => {
    const lookup = client({
      "auth.test": { ok: true, user_id: "U1" },
    }).getBotAppId("xoxb-made-up");
    await expect(lookup).rejects.toThrow(
      "Slack auth.test response missing bot_id",
    );
  });

  it("fails with the Slack error when auth.test is refused", async () => {
    const lookup = client({
      "auth.test": { ok: false, error: "invalid_auth" },
    }).getBotAppId("xoxb-made-up");
    await expect(lookup).rejects.toThrow(
      "Slack auth.test failed: invalid_auth",
    );
  });

  it("bots.info failures name the Slack error, never the token", async () => {
    const lookup = client({
      "auth.test": authOk,
      "bots.info": { ok: false, error: "missing_scope" },
    }).getBotAppId("xoxb-made-up");
    await expect(lookup).rejects.toThrow(
      "Slack bots.info failed: missing_scope",
    );
  });
});
