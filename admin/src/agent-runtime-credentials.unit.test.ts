/**
 * admin/src/agent-runtime-credentials.unit.test.ts
 * Pure parts of the runtime-only credential record: name and value
 * validation, the record-over-bundle merge and the best-effort admin read.
 */

import { describe, expect, it } from "bun:test";
import {
  isRuntimeCredentialName,
  RUNTIME_CREDENTIAL_NAMES,
  resolveRuntimeCredentialsOrEmpty,
  SLACK_RUNTIME_CREDENTIAL_NAMES,
  validateRuntimeCredentialValues,
  withRuntimeCredentials,
} from "./agent-runtime-credentials.ts";
import { UnprocessableEntityError } from "./errors.ts";

describe("runtime credential names", () => {
  it("accepts the Slack bot and app tokens only", () => {
    expect([...SLACK_RUNTIME_CREDENTIAL_NAMES]).toEqual([
      "SLACK_BOT_TOKEN",
      "SLACK_APP_TOKEN",
    ]);
    expect(RUNTIME_CREDENTIAL_NAMES).toContain("SLACK_APP_TOKEN");
    expect(isRuntimeCredentialName("SLACK_BOT_TOKEN")).toBe(true);
    expect(isRuntimeCredentialName("WIDGET_KEY")).toBe(false);
  });
});

describe("validateRuntimeCredentialValues", () => {
  it("returns the values when every name is allowed and non-empty", () => {
    expect(
      validateRuntimeCredentialValues({ SLACK_BOT_TOKEN: "xoxb-fake" }),
    ).toEqual({ SLACK_BOT_TOKEN: "xoxb-fake" });
  });

  it("rejects an empty body, an unknown name and an empty value, naming no value", () => {
    expect(() => validateRuntimeCredentialValues({})).toThrow(
      UnprocessableEntityError,
    );
    expect(() =>
      validateRuntimeCredentialValues({ WIDGET_KEY: "sprocket-secret" }),
    ).toThrow(/WIDGET_KEY is not a runtime credential/);
    try {
      validateRuntimeCredentialValues({ WIDGET_KEY: "sprocket-secret" });
    } catch (err) {
      expect((err as Error).message).not.toContain("sprocket-secret");
    }
    expect(() =>
      validateRuntimeCredentialValues({ SLACK_APP_TOKEN: "  " }),
    ).toThrow(/SLACK_APP_TOKEN must be a non-empty string/);
  });
});

describe("withRuntimeCredentials (record first, bundle as fallback)", () => {
  it("uses the record value over the bundle value", () => {
    expect(
      withRuntimeCredentials(
        { SLACK_BOT_TOKEN: "xoxb-bundle", OTHER: "o" },
        { SLACK_BOT_TOKEN: "xoxb-record" },
      ),
    ).toEqual({ SLACK_BOT_TOKEN: "xoxb-record", OTHER: "o" });
  });

  it("falls back to the bundle when the record has no or an empty value", () => {
    expect(
      withRuntimeCredentials(
        { SLACK_APP_TOKEN: "xapp-bundle" },
        { SLACK_APP_TOKEN: "" },
      ),
    ).toEqual({ SLACK_APP_TOKEN: "xapp-bundle" });
    expect(withRuntimeCredentials(undefined, undefined)).toEqual({});
  });
});

describe("resolveRuntimeCredentialsOrEmpty", () => {
  it("is empty with no service or a failing read, else the values", async () => {
    expect(await resolveRuntimeCredentialsOrEmpty(undefined, "a")).toEqual({});
    expect(
      await resolveRuntimeCredentialsOrEmpty(
        {
          resolve: async () => {
            throw new Error("boom");
          },
        },
        "a",
      ),
    ).toEqual({});
    expect(
      await resolveRuntimeCredentialsOrEmpty(
        { resolve: async () => ({ SLACK_BOT_TOKEN: "xoxb-x" }) },
        "a",
      ),
    ).toEqual({ SLACK_BOT_TOKEN: "xoxb-x" });
  });
});
