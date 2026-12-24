/**
 * admin/src/chat-api.unit.test.ts
 * Settings of the admin chat API: the per-person send rate limit and the
 * public base URL used for console links.
 */

import { describe, expect, it } from "bun:test";
import {
  DEFAULT_CHAT_SENDS_PER_MINUTE,
  parseChatApiConfig,
} from "./chat-api.ts";

describe("parseChatApiConfig", () => {
  it("defaults to 30 sends per minute and no link base", () => {
    expect(parseChatApiConfig({})).toEqual({ sendsPerMinute: 30 });
    expect(DEFAULT_CHAT_SENDS_PER_MINUTE).toBe(30);
  });

  it("reads a positive integer limit", () => {
    expect(
      parseChatApiConfig({ SHIPWRIGHT_ADMIN_CHAT_SENDS_PER_MINUTE: " 12 " })
        .sendsPerMinute,
    ).toBe(12);
  });

  it("falls back to the default for zero, negative or non-numeric values", () => {
    for (const v of ["0", "-3", "ten", "1.5", ""]) {
      expect(
        parseChatApiConfig({ SHIPWRIGHT_ADMIN_CHAT_SENDS_PER_MINUTE: v })
          .sendsPerMinute,
      ).toBe(30);
    }
  });

  it("takes the console link base from the admin public base URL", () => {
    expect(
      parseChatApiConfig({
        SHIPWRIGHT_ADMIN_APP_BASE_URL: " https://admin.example.com ",
      }).publicBaseUrl,
    ).toBe("https://admin.example.com");
    expect(
      parseChatApiConfig({ SHIPWRIGHT_ADMIN_APP_BASE_URL: "  " }).publicBaseUrl,
    ).toBeUndefined();
  });
});
