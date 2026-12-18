import { describe, expect, test } from "bun:test";
import {
  CUSTOM_PLATFORM_SOURCE_NAMES,
  credentialSourceTokenVar,
  customPlatformNameForKey,
  generatedRecordNameForTokenVar,
  platformCredentialSource,
  platformRecordName,
} from "./credential-source.ts";

describe("credentialSourceTokenVar", () => {
  test("agent-env source names its key", () => {
    expect(credentialSourceTokenVar("agent-env:WIDGETS_KEY")).toBe(
      "WIDGETS_KEY",
    );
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

  test("an agent-env key maps to a record name only for the tools token", () => {
    expect(
      generatedRecordNameForTokenVar("SHIPWRIGHT_AGENT_TOOLS_API_KEY"),
    ).toBe("SHIPWRIGHT_AGENT_TOOLS_API_KEY");
    expect(generatedRecordNameForTokenVar("SLACK_BOT_TOKEN")).toBeNull();
    expect(
      generatedRecordNameForTokenVar("SHIPWRIGHT_TASK_STORE_TOKEN"),
    ).toBeNull();
  });
});
