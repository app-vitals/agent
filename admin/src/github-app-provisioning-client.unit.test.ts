/**
 * admin/src/github-app-provisioning-client.unit.test.ts
 * Unit tests for buildAgentAppManifest. No I/O, no network — shape assertions only.
 */

import { describe, expect, it } from "bun:test";
import { buildAgentAppManifest } from "./github-app-provisioning-client.ts";

const NAME = "test-agent";
const REDIRECT = "https://shipwright.example.com/admin/provision/complete";
const SETUP_URL = "https://shipwright.example.com/admin/provision/setup";

describe("buildAgentAppManifest", () => {
  describe("without redirectUri/setupUrl (unit)", () => {
    const manifest = buildAgentAppManifest(NAME);

    // workflows write is opt-in (template setting), so the default omits it.
    it("locks in exactly the three default permission scopes, no extras", () => {
      expect(manifest.default_permissions).toEqual({
        contents: "write",
        pull_requests: "write",
        actions: "read",
      });
      expect(Object.keys(manifest.default_permissions).sort()).toEqual(
        ["actions", "contents", "pull_requests"].sort(),
      );
    });

    it("requests actions write only when the actions flag is true", () => {
      expect(
        buildAgentAppManifest(NAME, { actions: true }).default_permissions,
      ).toEqual({
        contents: "write",
        pull_requests: "write",
        actions: "write",
      });
      expect(
        buildAgentAppManifest(NAME, { actions: false }).default_permissions
          .actions,
      ).toBe("read");
    });

    it("adds workflows write only when the workflows flag is true", () => {
      expect(
        buildAgentAppManifest(NAME, { workflows: true }).default_permissions,
      ).toEqual({
        contents: "write",
        pull_requests: "write",
        actions: "read",
        workflows: "write",
      });
      expect(
        buildAgentAppManifest(NAME, { workflows: false }).default_permissions,
      ).not.toHaveProperty("workflows");
    });

    it("sets public: false", () => {
      expect(manifest.public).toBe(false);
    });

    it("uses appName in the manifest name field", () => {
      expect(manifest.name).toBe(NAME);
    });

    it("omits redirect_url when no redirectUri provided", () => {
      expect(manifest.redirect_url).toBeUndefined();
    });

    it("omits setup_url when no setupUrl provided", () => {
      expect(manifest.setup_url).toBeUndefined();
    });

    it("does not add hook_attributes (no webhook receiver exists)", () => {
      expect(manifest).not.toHaveProperty("hook_attributes");
    });

    it("sets url to the agent app homepage URL", () => {
      expect(manifest.url).toBe("https://shipwrightharness.com");
    });
  });

  describe("public option", () => {
    it("emits public: true only when the option is on", () => {
      expect(buildAgentAppManifest(NAME, { public: true }).public).toBe(true);
    });

    it("emits public: false when the option is false or omitted", () => {
      expect(buildAgentAppManifest(NAME, { public: false }).public).toBe(false);
      expect(
        buildAgentAppManifest(NAME, { redirectUri: REDIRECT }).public,
      ).toBe(false);
    });
  });

  describe("provisioning (with redirectUri and setupUrl)", () => {
    const manifest = buildAgentAppManifest(NAME, {
      redirectUri: REDIRECT,
      setupUrl: SETUP_URL,
    });

    it("wires redirectUri into redirect_url", () => {
      expect(manifest.redirect_url).toBe(REDIRECT);
    });

    it("wires setupUrl into setup_url", () => {
      expect(manifest.setup_url).toBe(SETUP_URL);
    });

    // workflows write is opt-in (template setting), so the default omits it.
    it("still locks in exactly the three default permission scopes", () => {
      expect(manifest.default_permissions).toEqual({
        contents: "write",
        pull_requests: "write",
        actions: "read",
      });
    });

    it("still sets public: false", () => {
      expect(manifest.public).toBe(false);
    });

    it("sets url to the agent app homepage URL", () => {
      expect(manifest.url).toBe("https://shipwrightharness.com");
    });
  });

  describe("provisioning with only redirectUri", () => {
    const manifest = buildAgentAppManifest(NAME, { redirectUri: REDIRECT });

    it("sets redirect_url", () => {
      expect(manifest.redirect_url).toBe(REDIRECT);
    });

    it("omits setup_url", () => {
      expect(manifest.setup_url).toBeUndefined();
    });

    it("sets url to the agent app homepage URL", () => {
      expect(manifest.url).toBe("https://shipwrightharness.com");
    });
  });
});
