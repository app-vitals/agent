/**
 * admin/src/mcp-builtin-slack.unit.test.ts
 * Validation of the built-in Slack entry's settings and tool allowlist, plus
 * the service-level rules (no credential, fixed name, resolved payload).
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { validateMcpServerInput } from "./agent-mcp-server-contract.ts";
import { UnprocessableEntityError } from "./errors.ts";
import {
  SLACK_BUILTIN_TOOLS,
  validateSlackSettings,
  validateSlackToolAllowlist,
} from "./mcp-builtin-slack.ts";

const builtin = {
  name: "slack",
  transport: "builtin" as const,
  builtin: "slack" as const,
};

describe("SLACK_BUILTIN_TOOLS", () => {
  it("matches the keys of SLACK_TOOL_METHODS in the runtime source", () => {
    // Admin may not import runtime modules, so read the source text.
    const src = readFileSync(
      new URL("../../runtime/slack-mcp-tools.ts", import.meta.url),
      "utf8",
    );
    const block = /SLACK_TOOL_METHODS[^=]*=\s*\{([\s\S]*?)\n\};/.exec(src);
    const keys = [...(block?.[1] ?? "").matchAll(/^\s{2}(\w+):/gm)].map(
      (m) => m[1],
    );
    expect(keys.length).toBeGreaterThan(0);
    expect([...(SLACK_BUILTIN_TOOLS as readonly string[])].sort()).toEqual(
      keys.sort(),
    );
  });
});

describe("validateSlackSettings", () => {
  it("defaults every field", () => {
    expect(validateSlackSettings({})).toEqual({
      allowChannels: [],
      denyChannels: [],
      allowBroadcast: false,
      rateLimitPerMin: null,
    });
  });

  it("trims, uppercases and de-duplicates channel ids", () => {
    const s = validateSlackSettings({
      allowChannels: [" c012abc ", "C012ABC", "g0a1"],
      denyChannels: ["d99"],
      allowBroadcast: true,
      rateLimitPerMin: 12,
    });
    expect(s).toEqual({
      allowChannels: ["C012ABC", "G0A1"],
      denyChannels: ["D99"],
      allowBroadcast: true,
      rateLimitPerMin: 12,
    });
  });

  it.each([
    ["bad id prefix", { allowChannels: ["X012"] }],
    ["too short id", { denyChannels: ["C1"] }],
    ["id with symbols", { allowChannels: ["C01-2"] }],
    ["non-string id", { allowChannels: [5] }],
    ["non-array list", { allowChannels: "C012" }],
    ["zero rate limit", { rateLimitPerMin: 0 }],
    ["negative rate limit", { rateLimitPerMin: -3 }],
    ["fractional rate limit", { rateLimitPerMin: 1.5 }],
    ["NaN rate limit", { rateLimitPerMin: Number.NaN }],
    ["string rate limit", { rateLimitPerMin: "5" }],
    ["non-boolean broadcast", { allowBroadcast: "yes" }],
    ["unknown key", { token: "x" }],
  ])("rejects %s with 422", (_l, input) => {
    expect(() => validateSlackSettings(input)).toThrow(
      UnprocessableEntityError,
    );
  });

  it("rejects a non-object", () => {
    expect(() => validateSlackSettings([])).toThrow(UnprocessableEntityError);
    expect(() => validateSlackSettings("x")).toThrow(UnprocessableEntityError);
  });
});

describe("validateSlackToolAllowlist", () => {
  it("rejects an empty list unless explicitly kept", () => {
    expect(() => validateSlackToolAllowlist([])).toThrow(
      UnprocessableEntityError,
    );
    expect(validateSlackToolAllowlist([], true)).toEqual([]);
  });

  it("accepts known tools and rejects unknown ones", () => {
    expect(validateSlackToolAllowlist(["post_message", "open_dm"])).toEqual([
      "post_message",
      "open_dm",
    ]);
    expect(() => validateSlackToolAllowlist(["drop_tables"])).toThrow(
      UnprocessableEntityError,
    );
  });
});

describe("validateMcpServerInput builtin", () => {
  it("accepts the built-in Slack entry with defaults and no credential", () => {
    const v = validateMcpServerInput({
      ...builtin,
      toolAllowlist: ["post_message"],
    });
    expect(v).toMatchObject({
      name: "slack",
      transport: "builtin",
      builtin: "slack",
      command: null,
      url: null,
      args: [],
      credentials: {},
      toolAllowlist: ["post_message"],
      enabled: true,
    });
    expect(v.settings?.allowBroadcast).toBe(false);
  });

  it("stores the validated settings and tool allowlist", () => {
    const v = validateMcpServerInput({
      ...builtin,
      toolAllowlist: ["post_message", "post_message"],
      settings: { allowChannels: ["c012"], rateLimitPerMin: 5 },
    });
    expect(v.toolAllowlist).toEqual(["post_message"]);
    expect(v.settings).toMatchObject({
      allowChannels: ["C012"],
      rateLimitPerMin: 5,
    });
  });

  it.each([
    ["credentials", { credentials: { TOKEN: "x" } }],
    ["a command", { command: "x" }],
    ["args", { args: ["x"] }],
    ["a url", { url: "https://x.example.com" }],
    ["another name", { name: "other" }],
    ["no kind", { builtin: undefined }],
    ["an unknown tool", { toolAllowlist: ["nope"] }],
    ["an empty allowlist", { toolAllowlist: [] }],
    ["an omitted allowlist", { toolAllowlist: undefined }],
    ["a bad channel", { settings: { allowChannels: ["nope"] } }],
  ])("rejects %s", (_l, patch) => {
    expect(() =>
      validateMcpServerInput({ ...builtin, ...patch } as never),
    ).toThrow(UnprocessableEntityError);
  });

  it("never echoes a credential value", () => {
    try {
      validateMcpServerInput({
        ...builtin,
        credentials: { TOKEN: "sk-secret-value" },
      });
    } catch (err) {
      expect((err as Error).message).not.toContain("sk-secret-value");
      return;
    }
    throw new Error("expected a throw");
  });

  it("rejects builtin/settings on a non-builtin transport", () => {
    expect(() =>
      validateMcpServerInput({
        name: "f",
        transport: "stdio",
        command: "x",
        settings: {},
      }),
    ).toThrow(UnprocessableEntityError);
  });
});
