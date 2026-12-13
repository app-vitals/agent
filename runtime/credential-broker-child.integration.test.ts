// startBroker feeds every audit line to `reportAudit` (the Sentry reporter):
// a denied request to the HTTP broker and to the gh socket each reach it, and
// the plain `write` sink still gets them.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBroker } from "./credential-broker-child.ts";

let running: Awaited<ReturnType<typeof startBroker>> | undefined;
let dir: string | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const ADMIN = "http://admin.test";

// Answers the admin resolved-routes call; nothing else may go upstream.
const fakeFetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url === `${ADMIN}/agents/a1/credential-routes/resolved`) {
    return Response.json({
      routes: [
        {
          name: "api",
          kind: "http",
          upstream: "http://upstream.test",
          policy: { methods: ["GET"], paths: ["/repos/**"] },
          credential: { source: "literal", value: "it-fake-credential-4b1e" },
        },
      ],
    });
  }
  throw new Error(`unexpected upstream fetch: ${url}`);
}) as typeof fetch;

describe.skipIf(process.platform === "win32")(
  "startBroker reports audit lines",
  () => {
    test("denied HTTP and gh-socket requests reach reportAudit", async () => {
      dir = mkdtempSync(join(tmpdir(), "broker-child-"));
      const sockPath = join(dir, "gh.sock");
      const reported: string[] = [];
      const written: string[] = [];
      running = await startBroker(
        {
          apiUrl: ADMIN,
          agentId: "a1",
          apiKey: "it-fake-runtime-key",
          port: 0,
          ghSocketPath: sockPath,
        },
        {
          fetch: fakeFetch,
          log: () => {},
          write: (line) => void written.push(line),
          reportAudit: (line) => void reported.push(line),
        },
      );

      const http = await fetch(
        `http://127.0.0.1:${running.port}/api/repos/a/b`,
        { method: "DELETE" },
      );
      expect(http.status).toBe(403);

      // An IP literal is never a gh host: the socket denies it.
      const gh = await fetch("http://10.0.0.1/repos/a/b", {
        unix: sockPath,
      } as RequestInit);
      expect(gh.status).toBe(400);

      const lines = reported.map(
        (l) => JSON.parse(l) as Record<string, unknown>,
      );
      expect(lines).toContainEqual(
        expect.objectContaining({
          route: "api",
          method: "DELETE",
          decision: "denied",
          status: 403,
        }),
      );
      expect(lines).toContainEqual(
        expect.objectContaining({
          event: "credential-broker.gh-socket",
          decision: "denied",
          status: 400,
        }),
      );
      expect(written).toEqual(reported);
    });
  },
);
