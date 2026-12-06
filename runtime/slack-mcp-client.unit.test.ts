import { describe, expect, test } from "bun:test";
import { createSlackClient, SlackApiError } from "./slack-mcp-client.ts";

const TOKEN = "xoxb-test-token-123";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe("slack client", () => {
  test("sends bearer token and form body, returns data", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const c = createSlackClient({
      token: TOKEN,
      fetch: async (url, init) => {
        seen = { url, init };
        return json({ ok: true, ts: "1.2" });
      },
    });
    const r = await c.call<{ ts: string }>("chat.postMessage", {
      channel: "C1",
      text: "hi",
      skip: undefined,
    });
    expect(r.ts).toBe("1.2");
    expect(seen?.url).toBe("https://slack.com/api/chat.postMessage");
    expect(
      (seen?.init.headers as Record<string, string> | undefined)?.Authorization,
    ).toBe(`Bearer ${TOKEN}`);
    expect(seen?.init.body).toBe("channel=C1&text=hi");
  });
  test("maps ok:false to a clear error", async () => {
    const c = createSlackClient({
      token: TOKEN,
      fetch: async () => json({ ok: false, error: "not_in_channel" }),
    });
    const e = await c.call("chat.postMessage", {}).catch((x) => x);
    expect(e).toBeInstanceOf(SlackApiError);
    expect(e.code).toBe("not_in_channel");
    expect(e.message).toContain("invite it first");
  });
  test("unknown code and missing_scope needed", async () => {
    const c = createSlackClient({
      token: TOKEN,
      fetch: async () =>
        json({ ok: false, error: "missing_scope", needed: "chat:write" }),
    });
    expect((await c.call("x").catch((x) => x)).message).toContain(
      "needed: chat:write",
    );
    const d = createSlackClient({
      token: TOKEN,
      fetch: async () => json({ ok: false, error: "weird" }),
    });
    expect((await d.call("x").catch((x) => x)).message).toContain("weird");
  });
  test("429 and HTTP errors", async () => {
    const c = createSlackClient({
      token: TOKEN,
      fetch: async () =>
        new Response("", { status: 429, headers: { "retry-after": "7" } }),
    });
    expect((await c.call("x").catch((x) => x)).message).toContain(
      "retry after 7s",
    );
    const d = createSlackClient({
      token: TOKEN,
      fetch: async () => new Response("", { status: 500 }),
    });
    expect((await d.call("x").catch((x) => x)).code).toBe("http_500");
  });
  test("network errors never leak the token", async () => {
    const c = createSlackClient({
      token: TOKEN,
      fetch: async () => {
        throw new Error(`boom ${TOKEN}`);
      },
    });
    const e = await c.call("x").catch((x) => x);
    expect(e.code).toBe("network_error");
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).toContain("[REDACTED]");
  });
  test("uploadBytes posts without auth header", async () => {
    let init: RequestInit | undefined;
    const c = createSlackClient({
      token: TOKEN,
      fetch: async (_u, i) => {
        init = i;
        return new Response("ok");
      },
    });
    await c.uploadBytes("https://up/x", "data");
    expect(init?.headers).toBeUndefined();
    const bad = createSlackClient({
      token: TOKEN,
      fetch: async () => new Response("", { status: 400 }),
    });
    await expect(bad.uploadBytes("https://up/x", "d")).rejects.toThrow(
      /HTTP 400/,
    );
  });
});
