import { describe, expect, it } from "bun:test";
import { parseChatCredentialConfig } from "./chat-credential-config.ts";

describe("parseChatCredentialConfig", () => {
  it("is enabled only for the exact value 'enabled'", () => {
    expect(
      parseChatCredentialConfig({
        SHIPWRIGHT_CHAT_TOKEN_MINT_ENABLED: "enabled",
      }),
    ).toEqual({ enabled: true });
  });

  it("is disabled when the flag is unset", () => {
    expect(parseChatCredentialConfig({})).toEqual({ enabled: false });
  });

  // The parser never throws: any invalid/unrecognized value fails closed.
  it.each(["true", "1", "ENABLED", "Enabled", " enabled", "disabled", ""])(
    "fails closed (disabled) for invalid value %p",
    (value) => {
      expect(
        parseChatCredentialConfig({
          SHIPWRIGHT_CHAT_TOKEN_MINT_ENABLED: value,
        }),
      ).toEqual({ enabled: false });
    },
  );

  it("ignores unrelated env vars", () => {
    expect(parseChatCredentialConfig({ OTHER: "enabled" })).toEqual({
      enabled: false,
    });
  });
});
