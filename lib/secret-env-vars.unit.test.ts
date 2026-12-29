import { describe, expect, test } from "bun:test";
import { allSecretEnvVars, SECRET_ENV_VARS } from "./secret-env-vars.ts";

describe("SECRET_ENV_VARS", () => {
  test("is a non-empty array", () => {
    expect(Array.isArray(SECRET_ENV_VARS)).toBe(true);
    expect(SECRET_ENV_VARS.length).toBeGreaterThan(0);
  });

  test("contains expected well-known secret env var names", () => {
    const expectedEntries = [
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "GH_APP_PRIVATE_KEY",
      "GH_APP_CLIENT_SECRET",
      "GH_TOKEN",
      "SLACK_BOT_TOKEN",
      "SLACK_APP_TOKEN",
      "SLACK_SIGNING_SECRET",
      "SLACK_CLIENT_SECRET",
      "SLACK_ADMIN_TOKEN",
      "SHIPWRIGHT_AGENT_API_KEY",
      "SHIPWRIGHT_TASK_STORE_TOKEN",
      "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
      "SHIPWRIGHT_CHAT_SERVICE_TOKEN",
      "SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN",
      "SHIPWRIGHT_ADMIN_API_KEYS",
      "SHIPWRIGHT_SESSION_SECRET",
      "SHIPWRIGHT_ENCRYPTION_KEY",
      "SHIPWRIGHT_ADMIN_VAPID_PRIVATE_KEY",
      "SHIPWRIGHT_ADMIN_PUSH_WEBHOOK_TOKEN",
      "SHIPWRIGHT_CHAT_PUSH_WEBHOOK_TOKEN",
      "GOOGLE_CLIENT_SECRET",
      "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
      "GROQ_API_KEY",
      "ELEVENLABS_API_KEY",
    ];

    for (const entry of expectedEntries) {
      expect(SECRET_ENV_VARS as readonly string[]).toContain(entry);
    }
  });

  test("has exactly the expected number of entries (catches accidental additions/removals)", () => {
    expect(SECRET_ENV_VARS.length).toBe(25);
  });

  test("every entry is a non-empty string", () => {
    for (const entry of SECRET_ENV_VARS) {
      expect(typeof entry).toBe("string");
      expect(entry.length).toBeGreaterThan(0);
    }
  });

  test("every entry looks like an env var name (uppercase snake case)", () => {
    for (const entry of SECRET_ENV_VARS) {
      expect(entry).toMatch(/^[A-Z][A-Z0-9_]*$/);
    }
  });

  test("has no duplicate entries", () => {
    const uniqueEntries = new Set(SECRET_ENV_VARS);
    expect(uniqueEntries.size).toBe(SECRET_ENV_VARS.length);
  });
});

describe("additional secret env vars", () => {
  test("CODEX_API_KEY is secret and not in the published tuple", () => {
    expect(allSecretEnvVars()).toContain("CODEX_API_KEY");
    expect(SECRET_ENV_VARS as readonly string[]).not.toContain("CODEX_API_KEY");
  });
});

describe("model gateway secrets", () => {
  test("the gateway token is scrubbed and not in the published tuple", () => {
    expect(allSecretEnvVars()).toContain("ANTHROPIC_AUTH_TOKEN");
    expect(SECRET_ENV_VARS as readonly string[]).not.toContain(
      "ANTHROPIC_AUTH_TOKEN",
    );
  });
});

describe("chat service secrets", () => {
  test("the chat service's own credential env vars are scrubbed", () => {
    expect(allSecretEnvVars()).toContain("CHAT_SEED_ADMIN_TOKEN");
    expect(allSecretEnvVars()).toContain("SHIPWRIGHT_CHAT_AGENTS_API_KEY");
  });
});
