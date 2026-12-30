/**
 * admin/src/agent-template-items.unit.test.ts
 * ATP-1.1: template item payload sealing.
 */

import { describe, expect, it } from "bun:test";
import { RUNTIME_CREDENTIAL_NAMES } from "./agent-runtime-credentials.ts";
import { SLACK_APP_ENV_NAMES } from "./agent-slack-app.ts";
import {
  AGENT_TEMPLATE_ITEM_KINDS,
  assertMarketplaceTemplateItem,
  assertTemplateEnvKeyAllowed,
  isTemplateProvisioningSettingKey,
  isTemplateSettingKey,
  openTemplateItemPayload,
  sealTemplateItemPayload,
  TEMPLATE_ENV_DENYLIST,
  TEMPLATE_PROVISIONING_SETTING_KEYS,
  TEMPLATE_SETTING_KEYS,
} from "./agent-template-items.ts";
import { normalizeTemplateItem } from "./agent-templates.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const crypto = makeStrictTokenCrypto("ab".repeat(32));
if (!crypto) throw new Error("test key rejected");

describe("sealTemplateItemPayload", () => {
  it("encrypts an env item's value and keeps other fields", () => {
    const sealed = sealTemplateItemPayload(
      "env",
      { value: "s3cret", secret: true },
      crypto,
    );
    expect(sealed.secret).toBe(true);
    expect(sealed.value).not.toBe("s3cret");
    expect(String(sealed.value).split(":")).toHaveLength(3);
    expect(openTemplateItemPayload("env", sealed, crypto)).toEqual({
      value: "s3cret",
      secret: true,
    });
  });

  it("does not mutate the input payload", () => {
    const payload = { value: "v" };
    sealTemplateItemPayload("env", payload, crypto);
    expect(payload).toEqual({ value: "v" });
  });

  it("rejects an env payload without a string value", () => {
    expect(() => sealTemplateItemPayload("env", {}, crypto)).toThrow(
      UnprocessableEntityError,
    );
    expect(() => sealTemplateItemPayload("env", { value: 1 }, crypto)).toThrow(
      UnprocessableEntityError,
    );
  });

  it("passes non-env kinds through unchanged", () => {
    const payload = { schedule: "0 9 * * *", prompt: "hi", value: "x" };
    for (const kind of ["tool", "plugin", "cron"] as const) {
      expect(sealTemplateItemPayload(kind, payload, crypto)).toBe(payload);
      expect(openTemplateItemPayload(kind, payload, crypto)).toBe(payload);
    }
  });
});

describe("assertTemplateEnvKeyAllowed", () => {
  it("rejects per-agent credential keys, case-insensitively", () => {
    for (const key of ["SLACK_BOT_TOKEN", "gh_token", "ANTHROPIC_API_KEY"]) {
      expect(() => assertTemplateEnvKeyAllowed(key)).toThrow(
        UnprocessableEntityError,
      );
    }
  });

  it("allows ordinary keys", () => {
    expect(() => assertTemplateEnvKeyAllowed("LINEAR_API_KEY")).not.toThrow();
  });

  it("rejects every Slack app detail name", () => {
    // Spelled out so that dropping a name from the constant also fails.
    expect([...SLACK_APP_ENV_NAMES].sort()).toEqual([
      "SLACK_APP_ID",
      "SLACK_CLIENT_ID",
      "SLACK_CLIENT_SECRET",
      "SLACK_SIGNING_SECRET",
    ]);
    for (const name of SLACK_APP_ENV_NAMES) {
      expect(() => assertTemplateEnvKeyAllowed(name)).toThrow(
        UnprocessableEntityError,
      );
    }
  });

  it("denylists every runtime credential name", () => {
    expect(RUNTIME_CREDENTIAL_NAMES).toContain(
      "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
    );
    for (const name of RUNTIME_CREDENTIAL_NAMES) {
      expect(TEMPLATE_ENV_DENYLIST.has(name)).toBe(true);
      expect(() => assertTemplateEnvKeyAllowed(name.toLowerCase())).toThrow(
        UnprocessableEntityError,
      );
    }
  });
});

describe("marketplace template items", () => {
  it("lists marketplace as an item kind and stores it unencrypted", () => {
    expect(AGENT_TEMPLATE_ITEM_KINDS).toContain("marketplace");
    const payload = { source: "example-org/plugins", ref: "v1" };
    expect(sealTemplateItemPayload("marketplace", payload, crypto)).toBe(
      payload,
    );
    expect(openTemplateItemPayload("marketplace", payload, crypto)).toBe(
      payload,
    );
  });

  it("accepts a valid name, source and ref (ref optional or null)", () => {
    expect(() =>
      assertMarketplaceTemplateItem("example-plugins", {
        source: "example-org/plugins",
      }),
    ).not.toThrow();
    expect(() =>
      assertMarketplaceTemplateItem("m.1_x", {
        source: "https://git.example.com/org/repo.git",
        ref: null,
      }),
    ).not.toThrow();
    expect(() =>
      assertMarketplaceTemplateItem("m", { source: "o/r", ref: "main" }),
    ).not.toThrow();
  });

  it("returns the per-agent API's 422 messages", () => {
    expect(() =>
      assertMarketplaceTemplateItem("m", {
        source: "https://user:pw@example.com/o/r",
      }),
    ).toThrow(
      "source must be a GitHub 'owner/repo' or an https git URL without credentials",
    );
    expect(() =>
      assertMarketplaceTemplateItem("m", { source: "not a repo" }),
    ).toThrow(UnprocessableEntityError);
    expect(() =>
      assertMarketplaceTemplateItem("-bad name", { source: "o/r" }),
    ).toThrow(
      "name must start with a letter or digit and contain only letters, digits, '.', '_' and '-'",
    );
    expect(() =>
      assertMarketplaceTemplateItem("m", { source: "o/r", ref: "a..b" }),
    ).toThrow("ref must be a plain branch, tag or sha");
  });
});

describe("policy setting template items (CFGUX-8.3)", () => {
  const save = (key: string, value: unknown) =>
    normalizeTemplateItem({ kind: "setting", key, payload: { value } });

  it("accepts valid booleans and integers", () => {
    expect(save("autoPostReviews", false).payload).toEqual({ value: false });
    expect(save("minConfidence", 0).payload).toEqual({ value: 0 });
    expect(save("maxFindings", 12).payload).toEqual({ value: 12 });
    expect(save("cleanupAfterDays", 0).payload).toEqual({ value: 0 });
  });

  it("rejects the values the agent update API rejects", () => {
    for (const [key, value] of [
      ["autoPostReviews", "true"],
      ["allowSelfReview", 1],
      ["cleanupMergedWorktrees", null],
      ["minConfidence", 101],
      ["minConfidence", 1.5],
      ["maxFindings", 0],
      ["cleanupAfterDays", -1],
      ["reviewRetentionDays", 3651],
    ] as const) {
      expect(() => save(key, value)).toThrow(UnprocessableEntityError);
    }
  });
});

describe("setting template items", () => {
  it("lists setting as an item kind and allowlists restrictSlackToMembers", () => {
    expect(AGENT_TEMPLATE_ITEM_KINDS).toContain("setting");
    expect(TEMPLATE_SETTING_KEYS).toEqual([
      "restrictSlackToMembers",
      "reviewOnRequest",
      "autoPostReviews",
      "allowSelfReview",
      "cleanupMergedWorktrees",
      "minConfidence",
      "maxFindings",
      "cleanupAfterDays",
      "reviewRetentionDays",
      "imageId",
      "services",
      "modelSignIn",
      "reviewAuthorAllowlist",
      "patchAuthorAllowlist",
    ]);
    expect(isTemplateSettingKey("reviewOnRequest")).toBe(true);
    expect(isTemplateSettingKey("reviewRetentionDays")).toBe(true);
    expect(isTemplateSettingKey("restrictSlackToMembers")).toBe(true);
    expect(isTemplateSettingKey("name")).toBe(false);
  });

  it("accepts an allowlisted key with a boolean value", () => {
    expect(
      normalizeTemplateItem({
        kind: "setting",
        key: "restrictSlackToMembers",
        payload: { value: true },
      }),
    ).toEqual({
      kind: "setting",
      key: "restrictSlackToMembers",
      payload: { value: true },
    });
  });

  it("accepts reviewOnRequest and an in-range reviewRetentionDays, rejecting an out-of-range one", () => {
    expect(
      normalizeTemplateItem({
        kind: "setting",
        key: "reviewOnRequest",
        payload: { value: false },
      }),
    ).toEqual({
      kind: "setting",
      key: "reviewOnRequest",
      payload: { value: false },
    });
    expect(() =>
      normalizeTemplateItem({
        kind: "setting",
        key: "reviewRetentionDays",
        payload: { value: 3651 },
      }),
    ).toThrow(UnprocessableEntityError);
    expect(
      normalizeTemplateItem({
        kind: "setting",
        key: "reviewRetentionDays",
        payload: { value: 30 },
      }).payload,
    ).toEqual({ value: 30 });
  });

  it("rejects an unknown key with 422", () => {
    expect(() =>
      normalizeTemplateItem({
        kind: "setting",
        key: "selfHosted",
        payload: { value: true },
      }),
    ).toThrow(UnprocessableEntityError);
  });

  it("rejects a missing, non-boolean or extra payload with 422", () => {
    for (const payload of [
      undefined,
      {},
      { value: "true" },
      { value: 1 },
      { value: true, extra: 1 },
    ]) {
      expect(() =>
        normalizeTemplateItem({
          kind: "setting",
          key: "restrictSlackToMembers",
          ...(payload ? { payload } : {}),
        }),
      ).toThrow(UnprocessableEntityError);
    }
  });
});

describe("provisioning setting template items", () => {
  it("keeps agent keys separate from the provisioning allowlist", () => {
    expect(TEMPLATE_SETTING_KEYS).not.toContain("githubAppWorkflows");
    expect(TEMPLATE_PROVISIONING_SETTING_KEYS).toEqual([
      "githubAppWorkflows",
      "githubAppActions",
    ]);
    expect(TEMPLATE_SETTING_KEYS).not.toContain("githubAppActions");
    expect(isTemplateProvisioningSettingKey("githubAppActions")).toBe(true);
    expect(isTemplateProvisioningSettingKey("githubAppWorkflows")).toBe(true);
    expect(isTemplateProvisioningSettingKey("restrictSlackToMembers")).toBe(
      false,
    );
  });

  it("accepts the key with a boolean value", () => {
    expect(
      normalizeTemplateItem({
        kind: "setting",
        key: "githubAppWorkflows",
        payload: { value: false },
      }),
    ).toEqual({
      kind: "setting",
      key: "githubAppWorkflows",
      payload: { value: false },
    });
  });

  it("accepts githubAppActions with a boolean and rejects a non-boolean", () => {
    expect(
      normalizeTemplateItem({
        kind: "setting",
        key: "githubAppActions",
        payload: { value: true },
      }).payload,
    ).toEqual({ value: true });
    expect(() =>
      normalizeTemplateItem({
        kind: "setting",
        key: "githubAppActions",
        payload: { value: "yes" },
      }),
    ).toThrow(UnprocessableEntityError);
  });

  it("rejects a non-boolean value", () => {
    expect(() =>
      normalizeTemplateItem({
        kind: "setting",
        key: "githubAppWorkflows",
        payload: { value: "yes" },
      }),
    ).toThrow(UnprocessableEntityError);
  });

  it("lists both allowed keys in the unknown-key error", () => {
    expect(() =>
      normalizeTemplateItem({
        kind: "setting",
        key: "nope",
        payload: { value: true },
      }),
    ).toThrow(
      "allowed: restrictSlackToMembers, reviewOnRequest, autoPostReviews, allowSelfReview, cleanupMergedWorktrees, minConfidence, maxFindings, cleanupAfterDays, reviewRetentionDays, imageId, services, modelSignIn, reviewAuthorAllowlist, patchAuthorAllowlist, githubAppWorkflows, githubAppActions",
    );
  });
});

describe("phaseMethodology template items", () => {
  const item = {
    kind: "phaseMethodology" as const,
    key: "dev-task",
    payload: { subagentType: "reviewer" },
  };

  it("lists phaseMethodology as an item kind", () => {
    expect(AGENT_TEMPLATE_ITEM_KINDS).toContain("phaseMethodology");
  });

  it("is accepted with no validate method supplied", () => {
    expect(normalizeTemplateItem(item)).toEqual(item);
    expect(normalizeTemplateItem(item, {})).toEqual(item);
    expect(normalizeTemplateItem(item, { validate: undefined })).toEqual(item);
  });

  it("calls the extension's validate with the phase and subagent type", () => {
    const calls: Array<[string, string]> = [];
    normalizeTemplateItem(item, {
      validate: (phase, value) => {
        calls.push([phase, value]);
      },
    });
    expect(calls).toEqual([["dev-task", "reviewer"]]);
  });

  it("turns a validate failure into a 422 with the extension's message", () => {
    const port = {
      validate: () => {
        throw new Error("unknown phase dev-task");
      },
    };
    expect(() => normalizeTemplateItem(item, port)).toThrow(
      UnprocessableEntityError,
    );
    expect(() => normalizeTemplateItem(item, port)).toThrow(
      "unknown phase dev-task",
    );
  });

  it("rejects a payload without a string subagentType", () => {
    expect(() =>
      normalizeTemplateItem({ ...item, payload: { subagentType: 3 } }),
    ).toThrow(UnprocessableEntityError);
    expect(() => normalizeTemplateItem({ ...item, payload: {} })).toThrow(
      UnprocessableEntityError,
    );
  });
});
