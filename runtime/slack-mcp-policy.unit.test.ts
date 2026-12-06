import { describe, expect, test } from "bun:test";
import {
  createSlackPolicy,
  findBroadcastMentions,
  parseSlackPolicyEnv,
  type SlackAuditRecord,
  type SlackPolicyConfig,
} from "./slack-mcp-policy.ts";

const base: SlackPolicyConfig = {
  allowChannels: [],
  denyChannels: [],
  rateLimitPerMin: 0,
  maxTextLength: 0,
  allowBroadcast: false,
};

function make(over: Partial<SlackPolicyConfig>, clock = { t: 0 }) {
  const audit: SlackAuditRecord[] = [];
  const policy = createSlackPolicy({
    config: { ...base, ...over },
    now: () => clock.t,
    audit: (r) => audit.push(r),
  });
  return { policy, audit, clock };
}

describe("findBroadcastMentions", () => {
  test("finds channel, here, everyone and subteam mentions", () => {
    expect(
      findBroadcastMentions(
        "hi <!channel> <!here|here> <!everyone> <!subteam^S123|@devs>",
      ),
    ).toHaveLength(4);
  });
  test("ignores user mentions and plain text", () => {
    expect(findBroadcastMentions("hello <@U123> and @channel")).toEqual([]);
  });
});

describe("policy", () => {
  test("blocks broadcast by default, allows when configured", () => {
    const a = make({});
    expect(() =>
      a.policy.check({
        tool: "post_message",
        channel: "C1",
        text: "<!here> hi",
      }),
    ).toThrow(/Broadcast/);
    expect(a.audit[0]).toEqual({
      tool: "post_message",
      channel: "C1",
      outcome: "denied:broadcast_blocked",
    });
    const b = make({ allowBroadcast: true });
    expect(() =>
      b.policy.check({
        tool: "post_message",
        channel: "C1",
        text: "<!here> hi",
      }),
    ).not.toThrow();
  });
  test("deny wins over allow; allow list restricts", () => {
    const p = make({
      allowChannels: ["C1", "C2"],
      denyChannels: ["C2"],
    }).policy;
    expect(() => p.check({ tool: "t", channel: "C1" })).not.toThrow();
    expect(() => p.check({ tool: "t", channel: "C2" })).toThrow(/deny list/);
    expect(() => p.check({ tool: "t", channel: "C3" })).toThrow(/allow list/);
    expect(() => p.check({ tool: "t", channel: "c1" })).not.toThrow();
  });
  test("text length cap", () => {
    const p = make({ maxTextLength: 5 }).policy;
    expect(() => p.check({ tool: "t", channel: "C1", text: "123456" })).toThrow(
      /limit is 5/,
    );
    expect(() =>
      p.check({ tool: "t", channel: "C1", text: "12345" }),
    ).not.toThrow();
  });
  test("rate limit uses the injected clock over a rolling minute", () => {
    const { policy, clock } = make({ rateLimitPerMin: 2 });
    policy.check({ tool: "t" });
    policy.check({ tool: "t" });
    expect(() => policy.check({ tool: "t" })).toThrow(/Rate limit/);
    clock.t = 60_001;
    expect(() => policy.check({ tool: "t" })).not.toThrow();
  });
});

describe("audit hygiene", () => {
  test("denied record never contains the text", () => {
    const { policy, audit } = make({});
    try {
      policy.check({
        tool: "post_message",
        channel: "C1",
        text: "<!here> secret-body",
      });
    } catch {}
    policy.record("post_message", "C1", "ok");
    expect(JSON.stringify(audit)).not.toContain("secret-body");
    expect(Object.keys(audit[0] as object).sort()).toEqual([
      "channel",
      "outcome",
      "tool",
    ]);
  });
});

describe("parseSlackPolicyEnv", () => {
  test("parses lists, numbers and flags with defaults", () => {
    const c = parseSlackPolicyEnv({
      SLACK_MCP_ALLOW_CHANNELS: "c1, c2",
      SLACK_MCP_DENY_CHANNELS: "C9",
      SLACK_MCP_RATE_LIMIT_PER_MIN: "5",
      SLACK_MCP_MAX_TEXT_LENGTH: "100",
      SLACK_MCP_ALLOW_BROADCAST: "true",
    });
    expect(c).toEqual({
      allowChannels: ["C1", "C2"],
      denyChannels: ["C9"],
      rateLimitPerMin: 5,
      maxTextLength: 100,
      allowBroadcast: true,
    });
    const d = parseSlackPolicyEnv({ SLACK_MCP_RATE_LIMIT_PER_MIN: "nope" });
    expect(d.rateLimitPerMin).toBe(30);
    expect(d.allowBroadcast).toBe(false);
  });
});
