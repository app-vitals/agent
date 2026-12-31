import { describe, expect, test } from "bun:test";
import { buildChildEnv } from "./child-env.ts";
import {
  CUSTOM_PLATFORM_SOURCE_NAMES,
  credentialSourceTokenVar,
  customPlatformNameForKey,
  googleServiceAccountOf,
  isServedCredentialSource,
  platformCredentialSource,
  platformRecordName,
  RECORD_ONLY_CREDENTIAL_NAMES,
  withoutRecordOnlyCredentials,
} from "./credential-source.ts";

describe("credentialSourceTokenVar", () => {
  test("the removed agent-env source names no key", () => {
    expect(credentialSourceTokenVar("agent-env:WIDGETS_KEY")).toBeNull();
  });

  test("platform sources map to their token var", () => {
    expect(credentialSourceTokenVar("platform:task-store")).toBe(
      "SHIPWRIGHT_TASK_STORE_TOKEN",
    );
    expect(credentialSourceTokenVar("platform:admin")).toBe(
      "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
    );
    expect(credentialSourceTokenVar("platform:chat")).toBe(
      "SHIPWRIGHT_CHAT_SERVICE_TOKEN",
    );
  });

  test("other sources and unknown platform names have no token var", () => {
    for (const s of ["literal", "github-app", "platform:nope", "platform:"]) {
      expect(credentialSourceTokenVar(s)).toBeNull();
    }
  });
});

describe("platformCredentialSource", () => {
  test("runtime fallback matches the broker allowlist", () => {
    expect(platformCredentialSource("task-store")?.runtimeFallback).toBe(true);
    expect(platformCredentialSource("chat")?.runtimeFallback).toBe(true);
    expect(platformCredentialSource("admin")?.runtimeFallback).toBe(false);
  });

  test("does not match inherited object keys", () => {
    expect(platformCredentialSource("constructor")).toBeNull();
  });
});

describe("custom platform sources", () => {
  test("allowlist is exactly slack-bot, groq, elevenlabs", () => {
    expect([...CUSTOM_PLATFORM_SOURCE_NAMES].sort()).toEqual([
      "elevenlabs",
      "groq",
      "slack-bot",
    ]);
  });

  test("token vars map and blank like other brokered credentials", () => {
    expect(credentialSourceTokenVar("platform:slack-bot")).toBe(
      "SLACK_BOT_TOKEN",
    );
    expect(credentialSourceTokenVar("platform:groq")).toBe("GROQ_API_KEY");
    expect(credentialSourceTokenVar("platform:elevenlabs")).toBe(
      "ELEVENLABS_API_KEY",
    );
  });

  test("env key to name; no names for the app token or admin token", () => {
    expect(customPlatformNameForKey("SLACK_BOT_TOKEN")).toBe("slack-bot");
    expect(customPlatformNameForKey("SLACK_APP_TOKEN")).toBeNull();
    expect(
      customPlatformNameForKey("SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN"),
    ).toBeNull();
    expect(customPlatformNameForKey("constructor")).toBeNull();
  });
});

describe("record-backed platform sources", () => {
  test("admin (the tools token) is read from the record first", () => {
    const admin = platformCredentialSource("admin");
    expect(admin && platformRecordName(admin)).toBe(
      "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
    );
    // Still a generated source: no custom route may name it.
    expect(admin?.runtimeCredential).toBeUndefined();
    expect(CUSTOM_PLATFORM_SOURCE_NAMES).not.toContain("admin");
  });

  test("custom runtime-held sources keep their record name", () => {
    const bot = platformCredentialSource("slack-bot");
    expect(bot && platformRecordName(bot)).toBe("SLACK_BOT_TOKEN");
  });

  test("task-store and chat stay bundle-only", () => {
    for (const name of ["task-store", "chat"]) {
      const source = platformCredentialSource(name);
      expect(source && platformRecordName(source)).toBeNull();
    }
  });
});

describe("record-only credential names", () => {
  test("a leftover bundle copy is stripped from a child env by the denylist or the mapping", () => {
    // GH_TOKEN is the exception: see the next test.
    const names = RECORD_ONLY_CREDENTIAL_NAMES.filter((n) => n !== "GH_TOKEN");
    const env = Object.fromEntries(names.map((n) => [n, "leftover"]));
    const child = buildChildEnv({ ...env, OPERATOR_VAR: "kept" });
    for (const name of names) {
      expect(name in child).toBe(false);
    }
    expect(child.OPERATOR_VAR).toBe("kept");
  });

  test("a GH_TOKEN in the runtime's env still reaches a child, so the name is not on the denylist", () => {
    expect(RECORD_ONLY_CREDENTIAL_NAMES).toContain("GH_TOKEN");
    expect(buildChildEnv({ GH_TOKEN: "deploy-pat" }).GH_TOKEN).toBe(
      "deploy-pat",
    );
  });

  test("withoutRecordOnlyCredentials drops those names and keeps the rest", () => {
    const input = { SLACK_BOT_TOKEN: "x", GH_TOKEN: "p", OTHER: "o" };
    expect(withoutRecordOnlyCredentials(input)).toEqual({ OTHER: "o" });
    expect(input).toEqual({
      SLACK_BOT_TOKEN: "x",
      GH_TOKEN: "p",
      OTHER: "o",
    });
  });
});

describe("google-service-account sources", () => {
  const source =
    "google-service-account:reader@example-project.iam.gserviceaccount.com";

  test("are served for http routes only and hide no token var", () => {
    expect(isServedCredentialSource("http", source)).toBe(true);
    for (const kind of ["git", "gh", "npm"]) {
      expect(isServedCredentialSource(kind, source)).toBe(false);
    }
    expect(credentialSourceTokenVar(source)).toBeNull();
  });

  test("name the account", () => {
    expect(googleServiceAccountOf(source)).toBe(
      "reader@example-project.iam.gserviceaccount.com",
    );
    expect(googleServiceAccountOf("literal")).toBeNull();
  });
});
