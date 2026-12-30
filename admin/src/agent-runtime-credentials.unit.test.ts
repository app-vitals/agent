/**
 * admin/src/agent-runtime-credentials.unit.test.ts
 * Pure parts of the runtime-only credential record: name and value
 * validation, the record-over-bundle merge and the best-effort admin read.
 */

import { describe, expect, it } from "bun:test";
import { RECORD_ONLY_CREDENTIAL_NAMES } from "@app-vitals/agent-lib/credential-source";
import {
  GITHUB_PAT_RUNTIME_CREDENTIAL_NAMES,
  isRuntimeCredentialName,
  PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES,
  RUNTIME_CREDENTIAL_NAMES,
  resolveRuntimeCredentialsOrEmpty,
  SLACK_RUNTIME_CREDENTIAL_NAMES,
  TASK_STORE_ADMIN_TOKEN_CREDENTIAL_NAMES,
  TOOLS_TOKEN_CREDENTIAL_NAMES,
  VOICE_RUNTIME_CREDENTIAL_NAMES,
  validateRuntimeCredentialValues,
  withRuntimeCredentials,
} from "./agent-runtime-credentials.ts";
import { UnprocessableEntityError } from "./errors.ts";

describe("runtime credential names", () => {
  it("accepts the Slack tokens and the voice API keys only", () => {
    expect([...SLACK_RUNTIME_CREDENTIAL_NAMES]).toEqual([
      "SLACK_BOT_TOKEN",
      "SLACK_APP_TOKEN",
    ]);
    expect(RUNTIME_CREDENTIAL_NAMES).toContain("SLACK_APP_TOKEN");
    expect([...VOICE_RUNTIME_CREDENTIAL_NAMES]).toEqual([
      "GROQ_API_KEY",
      "ELEVENLABS_API_KEY",
    ]);
    expect(isRuntimeCredentialName("GROQ_API_KEY")).toBe(true);
    expect(isRuntimeCredentialName("ELEVENLABS_API_KEY")).toBe(true);
    // The voice id is a setting, not a secret.
    expect(isRuntimeCredentialName("ELEVENLABS_VOICE_ID")).toBe(false);
    expect(isRuntimeCredentialName("SLACK_BOT_TOKEN")).toBe(true);
    expect(isRuntimeCredentialName("WIDGET_KEY")).toBe(false);
  });
});

describe("task-store admin token credential name", () => {
  it("is on the record allowlist next to the Slack tokens", () => {
    expect([...TASK_STORE_ADMIN_TOKEN_CREDENTIAL_NAMES]).toEqual([
      "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
    ]);
    expect(isRuntimeCredentialName("SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN")).toBe(
      true,
    );
    expect(
      validateRuntimeCredentialValues({
        SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "ts-admin-fake",
      }),
    ).toEqual({ SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "ts-admin-fake" });
  });

  it("uses the record value and ignores the bundle value", () => {
    const bundle = { SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "bundle-token" };
    expect(
      withRuntimeCredentials(bundle, {
        SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "record-token",
      }).SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN,
    ).toBe("record-token");
    expect(
      withRuntimeCredentials(bundle, {}).SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN,
    ).toBeUndefined();
    expect(
      withRuntimeCredentials(bundle, {
        SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "",
      }).SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN,
    ).toBeUndefined();
  });
});

describe("tools token credential name", () => {
  it("is on the record allowlist and is platform-minted", () => {
    expect([...TOOLS_TOKEN_CREDENTIAL_NAMES]).toEqual([
      "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
    ]);
    expect(isRuntimeCredentialName("SHIPWRIGHT_AGENT_TOOLS_API_KEY")).toBe(
      true,
    );
    expect([...PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES]).toEqual([
      "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
    ]);
  });

  it("uses the record value and ignores the bundle value", () => {
    const bundle = { SHIPWRIGHT_AGENT_TOOLS_API_KEY: "bundle-tools" };
    expect(
      withRuntimeCredentials(bundle, {
        SHIPWRIGHT_AGENT_TOOLS_API_KEY: "record-tools",
      }).SHIPWRIGHT_AGENT_TOOLS_API_KEY,
    ).toBe("record-tools");
    expect(
      withRuntimeCredentials(bundle, {}).SHIPWRIGHT_AGENT_TOOLS_API_KEY,
    ).toBeUndefined();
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

describe("withRuntimeCredentials (record only)", () => {
  it("uses the record value (the bundle value is dropped)", () => {
    expect(
      withRuntimeCredentials(
        { SLACK_BOT_TOKEN: "xoxb-bundle", OTHER: "o" },
        { SLACK_BOT_TOKEN: "xoxb-record" },
      ),
    ).toEqual({ SLACK_BOT_TOKEN: "xoxb-record", OTHER: "o" });
  });

  it("ignores a bundle value when the record has no or an empty value", () => {
    expect(
      withRuntimeCredentials(
        { SLACK_APP_TOKEN: "xapp-bundle", OTHER: "o" },
        { SLACK_APP_TOKEN: "" },
      ),
    ).toEqual({ OTHER: "o" });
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

describe("record-only names", () => {
  it("match the whole record allowlist", () => {
    expect([...RECORD_ONLY_CREDENTIAL_NAMES].sort()).toEqual(
      [...RUNTIME_CREDENTIAL_NAMES].sort(),
    );
    expect(RECORD_ONLY_CREDENTIAL_NAMES).toContain("GH_TOKEN");
  });
});

describe("GitHub PAT credential name", () => {
  it("is accepted by the record", () => {
    expect([...GITHUB_PAT_RUNTIME_CREDENTIAL_NAMES]).toEqual(["GH_TOKEN"]);
    expect(isRuntimeCredentialName("GH_TOKEN")).toBe(true);
    expect(validateRuntimeCredentialValues({ GH_TOKEN: "pat-fake" })).toEqual({
      GH_TOKEN: "pat-fake",
    });
    expect(PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES).not.toContain("GH_TOKEN");
  });

  it("is read from the record only; a bundle value is ignored", () => {
    const bundle = { GH_TOKEN: "bundle-pat" };
    expect(
      withRuntimeCredentials(bundle, { GH_TOKEN: "record-pat" }).GH_TOKEN,
    ).toBe("record-pat");
    expect(withRuntimeCredentials(bundle, {})).toEqual({});
  });
});
