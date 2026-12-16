import { describe, expect, test } from "bun:test";
import {
  credentialSourceTokenVar,
  platformCredentialSource,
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
