/**
 * agent/src/runtime/agent-config-client.integration.test.ts
 *
 * Integration test of the runtime config-sync path (the `getConfig` adapter
 * wired in entrypoint-main.ts: AgentConfigClient -> HttpShipwrightRuntimeClient)
 * against a real fake admin server on localhost (Bun.serve, real sockets).
 *
 * Covers: success, non-2xx, timeout and malformed-body paths, plus the
 * RecordedAgentConfigClient cassette double.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentConfigResponse } from "@app-vitals/agent-admin";
import {
  type AgentConfigClient,
  RecordedAgentConfigClient,
} from "./agent-config-client.ts";
import {
  HttpShipwrightRuntimeClient,
  ShipwrightClientError,
} from "./shipwright-runtime-client.ts";

const API_KEY = "test-bearer-key";

const SAMPLE_CONFIG: AgentConfigResponse = {
  specialty: "coding",
  env: { ANTHROPIC_MODEL: "claude-sonnet-4-6" },
  allowedTools: ["Read", "Bash"],
  plugins: [{ marketplace: "shipwright", plugin: "my-plugin" }],
  repos: [],
  reviewAuthorAllowlist: [],
  patchAuthorAllowlist: [],
  restrictSlackToMembers: false,
  memberEmails: [],
  autoPostReviews: true,
  allowSelfReview: false,
  minConfidence: 75,
  maxFindings: 5,
  cleanupMergedWorktrees: true,
  cleanupAfterDays: 14,
};

// Agent id selects the fake server's behaviour.
let server: ReturnType<typeof Bun.serve>;
let seenAuth: string | null = null;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const match = new URL(req.url).pathname.match(
        /^\/agents\/([^/]+)\/config$/,
      );
      if (!match) return new Response("not found", { status: 404 });
      seenAuth = req.headers.get("Authorization");
      switch (match[1]) {
        case "ok":
          return Response.json(SAMPLE_CONFIG);
        case "missing":
          return Response.json({ error: "Not found" }, { status: 404 });
        case "denied":
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        case "boom":
          return Response.json({ error: "Internal" }, { status: 500 });
        case "malformed":
          return new Response("{not json", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        case "slow":
          await Bun.sleep(2_000);
          return Response.json(SAMPLE_CONFIG);
        default:
          return new Response("not found", { status: 404 });
      }
    },
  });
});

afterAll(() => {
  server.stop(true);
});

function makeClient(timeoutMs?: number): AgentConfigClient {
  const http = new HttpShipwrightRuntimeClient({
    apiUrl: `http://localhost:${server.port}`,
    apiKey: API_KEY,
    fetchFn:
      timeoutMs === undefined
        ? undefined
        : (url, init) => {
            const signal = AbortSignal.timeout(timeoutMs);
            return url instanceof Request
              ? fetch(new Request(url, { signal }))
              : fetch(url, { ...init, signal });
          },
  });
  // Same adapter shape as entrypoint-main.ts
  return { getConfig: (id) => http.getAgentConfigBundle(id) };
}

describe("runtime config client against a fake admin server", () => {
  it("returns the config and sends the bearer token on 200", async () => {
    const result = await makeClient().getConfig("ok");

    expect(result).toEqual(SAMPLE_CONFIG);
    expect(seenAuth).toBe(`Bearer ${API_KEY}`);
  });

  it.each([
    ["missing", 404],
    ["denied", 401],
    ["boom", 500],
  ])(
    "throws ShipwrightClientError with the status for %s",
    async (id, status) => {
      const err = await makeClient()
        .getConfig(id)
        .catch((e) => e);

      expect(err).toBeInstanceOf(ShipwrightClientError);
      expect(err.statusCode).toBe(status);
      expect(err.message).toContain(`/agents/${id}/config`);
    },
  );

  it("rejects when the server is slower than the caller's timeout", async () => {
    const start = Date.now();
    const err = await makeClient(100)
      .getConfig("slow")
      .catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ShipwrightClientError);
    expect(Date.now() - start).toBeLessThan(1_500);
  });

  it("rejects (without a ShipwrightClientError) on a malformed 200 body", async () => {
    const err = await makeClient()
      .getConfig("malformed")
      .catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ShipwrightClientError);
  });

  it("RecordedAgentConfigClient returns its cassette for any agent id", async () => {
    const client = new RecordedAgentConfigClient(SAMPLE_CONFIG);

    expect(await client.getConfig("a")).toEqual(SAMPLE_CONFIG);
    expect(await client.getConfig("b")).toEqual(SAMPLE_CONFIG);
  });
});
