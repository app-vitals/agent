// A denied call through the real broker handler reaches a fake Sentry client
// exactly once, and an allowed call reaches it never.

import { afterEach, describe, expect, test } from "bun:test";
import {
  type BrokerRoute,
  createCredentialBrokerHandler,
} from "./credential-broker.ts";
import {
  type BrokerEventClient,
  createBrokerAuditReporter,
} from "./credential-broker-sentry.ts";

let upstream: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  upstream?.stop(true);
  upstream = undefined;
});

describe("broker decisions reach Sentry", () => {
  test("a denied request is reported once; allowed is not", async () => {
    upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ ok: true }),
    });
    const events: Parameters<BrokerEventClient["captureMessage"]>[] = [];
    const report = createBrokerAuditReporter({
      client: { captureMessage: (...a) => void events.push(a) },
    });
    const route: BrokerRoute = {
      name: "api",
      upstream: `http://127.0.0.1:${upstream.port}`,
      policy: { methods: ["GET"], paths: ["/repos/**"] },
      credential: "it-fake-credential-9f3a",
    };
    const handler = createCredentialBrokerHandler({
      routes: () => [route],
      write: report,
    });
    const call = (method: string, path: string) =>
      handler(
        new Request(`http://broker.test/api${path}?token=qs-secret`, {
          method,
          headers: { authorization: "Bearer hdr-secret" },
        }),
      );

    expect((await call("GET", "/repos/a/b")).status).toBe(200);
    expect((await call("DELETE", "/repos/a/b/pulls/7")).status).toBe(403);
    expect((await call("DELETE", "/repos/a/b/pulls/8")).status).toBe(403);

    expect(events).toHaveLength(1);
    const [message, hint] = events[0] ?? [];
    expect(message).toBe(
      "credential broker denied: DELETE api /repos/a/b/pulls/:id",
    );
    expect(hint?.tags).toMatchObject({
      route: "api",
      method: "DELETE",
      decision: "denied",
      status: "403",
    });
    const out = JSON.stringify(events);
    for (const s of ["it-fake-credential", "hdr-secret", "qs-secret"])
      expect(out).not.toContain(s);
  });

  test("denied git requests for two repos are one event", async () => {
    const events: Parameters<BrokerEventClient["captureMessage"]>[] = [];
    const lines: string[] = [];
    const report = createBrokerAuditReporter({
      client: { captureMessage: (...a) => void events.push(a) },
    });
    const route: BrokerRoute = {
      name: "git",
      kind: "git",
      upstream: "http://127.0.0.1:1",
      policy: { methods: ["GET", "POST"], paths: [] },
      credential: "it-fake-credential-9f3a",
    };
    const handler = createCredentialBrokerHandler({
      routes: () => [route],
      write: (line) => {
        lines.push(line);
        report(line);
      },
    });
    const fetchRefs = (repo: string) =>
      handler(
        new Request(
          `http://broker.test/git/${repo}.git/info/refs?service=git-upload-pack`,
          { headers: { authorization: "Basic hdr-secret" } },
        ),
      );

    expect((await fetchRefs("acme/app")).status).toBe(403);
    expect((await fetchRefs("acme/other")).status).toBe(403);

    expect(lines.map((l) => JSON.parse(l).kind)).toEqual(["git", "git"]);
    expect(events).toHaveLength(1);
    const [message, hint] = events[0] ?? [];
    expect(message).toBe("credential broker denied: GET git");
    expect(hint?.fingerprint).toEqual([
      "credential-broker",
      "git",
      "GET",
      "denied",
    ]);
    expect(hint?.tags.path_pattern).toBe("/acme/app.git/info/refs");
    const out = JSON.stringify(events);
    for (const s of ["it-fake-credential", "hdr-secret", "git-upload-pack"])
      expect(out).not.toContain(s);
  });
});
