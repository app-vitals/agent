import { describe, expect, test } from "bun:test";
import {
  type BrokerEventClient,
  createBrokerAuditReporter,
  pathPattern,
} from "./credential-broker-sentry.ts";

type Captured = Parameters<BrokerEventClient["captureMessage"]>;

function setup(windowMs = 1000) {
  const events: Captured[] = [];
  let t = 0;
  const report = createBrokerAuditReporter({
    client: { captureMessage: (...a) => void events.push(a) },
    now: () => t,
    windowMs,
    maxGroups: 3,
  });
  return {
    events,
    report,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const line = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    ts: "2026-01-01T00:00:00.000Z",
    event: "credential-broker.request",
    route: "api",
    method: "GET",
    path: "/repos/acme/app/pulls/12",
    decision: "denied",
    status: 403,
    durationMs: 1,
    ...over,
  });

describe("pathPattern", () => {
  test("collapses numeric, uuid and long hex ids", () => {
    expect(pathPattern("/repos/a/b/pulls/12/comments/9001")).toBe(
      "/repos/a/b/pulls/:id/comments/:id",
    );
    expect(pathPattern("/x/3f2b8c1e-0a4d-4b7e-9c11-2d5e6f708192/y")).toBe(
      "/x/:id/y",
    );
    expect(pathPattern("/git/commits/a1b2c3d4e5f6")).toBe("/git/commits/:id");
  });
  test("keeps words and drops any query", () => {
    expect(pathPattern("/repos/acme/app?token=abc123456")).toBe(
      "/repos/acme/app",
    );
    expect(pathPattern("/")).toBe("/");
  });
});

describe("createBrokerAuditReporter", () => {
  test("reports denied, unavailable, error and failed signed push", () => {
    const { events, report } = setup();
    report(line({ decision: "denied", path: "/a" }));
    report(line({ decision: "unavailable", status: 503, path: "/b" }));
    report(line({ decision: "error", status: 502, path: "/c" }));
    report(
      line({
        decision: "allowed",
        outcome: "failed",
        route: null,
        path: "/_signed-push",
        method: "POST",
      }),
    );
    expect(events).toHaveLength(4);
    expect(events[3]?.[1].tags.decision).toBe("signed-push-failed");
  });

  test("failed push carries a reason tag, fingerprint and level per reason", () => {
    const expected: [string, "warning" | "error"][] = [
      ["busy", "warning"],
      ["rejected", "warning"],
      ["timeout", "error"],
      ["worker-crash", "error"],
      ["auth", "error"],
      ["other", "error"],
    ];
    for (const [reason, level] of expected) {
      const { events, report } = setup();
      report(
        line({
          decision: "allowed",
          outcome: "failed",
          reason,
          route: null,
          path: "/_signed-push",
          method: "POST",
        }),
      );
      const [, hint] = events[0] ?? [];
      expect(hint?.tags.reason).toBe(reason);
      expect(hint?.fingerprint.at(-1)).toBe(reason);
      expect(hint?.level).toBe(level);
    }
  });

  test("different reasons are separate groups; unknown reason becomes other", () => {
    const { events, report } = setup();
    const push = (reason?: string) =>
      report(
        line({
          decision: "allowed",
          outcome: "failed",
          route: null,
          path: "/_signed-push",
          method: "POST",
          ...(reason ? { reason } : {}),
        }),
      );
    push("busy");
    push("timeout");
    push("free text");
    expect(events).toHaveLength(3);
    expect(events[2]?.[1].tags.reason).toBe("other");
  });

  test("never reports allowed, unknown-route or unparseable lines", () => {
    const { events, report } = setup();
    report(line({ decision: "allowed", status: 200 }));
    report(line({ decision: "allowed", outcome: "pushed" }));
    report(line({ decision: "unknown-route" }));
    report("not json");
    report("null");
    report(line({ event: "something-else" }));
    expect(events).toHaveLength(0);
  });

  test("groups by route, method and path pattern, counting repeats", () => {
    const { events, report, advance } = setup();
    report(line({ path: "/repos/a/b/pulls/1" }));
    report(line({ path: "/repos/a/b/pulls/2" }));
    report(line({ path: "/repos/a/b/pulls/3" }));
    expect(events).toHaveLength(1);
    expect(events[0]?.[1].tags.path_pattern).toBe("/repos/a/b/pulls/:id");
    expect(events[0]?.[1].fingerprint).toContain("/repos/a/b/pulls/:id");
    report(line({ method: "POST", path: "/repos/a/b/pulls/1" }));
    expect(events).toHaveLength(2);
    advance(1000);
    report(line({ path: "/repos/a/b/pulls/4" }));
    expect(events).toHaveLength(3);
    expect(events[2]?.[1].tags.repeats_since_last).toBe("2");
    advance(1000);
    report(line({ path: "/repos/a/b/pulls/5" }));
    expect(events[3]?.[1].tags.repeats_since_last).toBeUndefined();
  });

  test("a retry loop sends a few events, and the group table stays bounded", () => {
    const { events, report } = setup();
    for (let i = 0; i < 5000; i++) report(line({ path: `/p/${i}` }));
    expect(events).toHaveLength(1);
    for (let i = 0; i < 20; i++) report(line({ path: `/q${"a".repeat(i)}` }));
    expect(events.length).toBeLessThanOrEqual(21);
  });

  test("reports gh-socket lines under the host", () => {
    const { events, report } = setup();
    report(
      JSON.stringify({
        event: "credential-broker.gh-socket",
        host: "api.github.com",
        method: "GET",
        path: "/user",
        credentialed: false,
        decision: "denied",
        status: 403,
      }),
    );
    expect(events[0]?.[1].tags.route).toBe("api.github.com");
  });

  test("event content comes only from the audit-line fields", () => {
    const { events, report } = setup();
    report(
      line({
        authorization: "Bearer sekret-header",
        headers: { cookie: "sekret-cookie" },
        query: "token=sekret-query",
        body: "sekret-body",
        credential: "sekret-cred",
      }),
    );
    const out = JSON.stringify(events);
    expect(out).not.toContain("sekret");
    expect(events[0]?.[0]).toBe(
      "credential broker denied: GET api /repos/acme/app/pulls/:id",
    );
  });

  test("a throwing client never propagates", () => {
    const report = createBrokerAuditReporter({
      client: {
        captureMessage: () => {
          throw new Error("down");
        },
      },
    });
    expect(() => report(line())).not.toThrow();
  });
});

describe("caller context tags", () => {
  test("adds agent_run and ua as tags and leaves the fingerprint alone", () => {
    const a = setup();
    a.report(line({ agent_run: "run-1", ua: "git" }));
    const b = setup();
    b.report(line());
    const [, hint] = a.events[0] as Captured;
    expect(hint.tags).toMatchObject({ agent_run: "run-1", ua: "git" });
    expect(hint.fingerprint).toEqual((b.events[0] as Captured)[1].fingerprint);
    expect(JSON.stringify(hint.fingerprint)).not.toContain("run-1");
  });

  test("omits absent or invalid values", () => {
    const a = setup();
    a.report(line({ agent_run: "bad id", ua: "X".repeat(40) }));
    a.report(line({ method: "POST", agent_run: 5 }));
    for (const [, hint] of a.events) {
      expect(hint.tags).not.toHaveProperty("agent_run");
      expect(hint.tags).not.toHaveProperty("ua");
    }
  });

  test("covers unavailable, error and failed-push events", () => {
    const a = setup();
    a.report(line({ decision: "unavailable", status: 503, agent_run: "r1" }));
    a.report(
      line({ decision: "error", status: 502, method: "POST", ua: "git" }),
    );
    a.report(
      line({
        decision: "allowed",
        outcome: "failed",
        reason: "auth",
        path: "/_signed-push",
        agent_run: "r2",
      }),
    );
    expect(a.events.map(([, h]) => h.tags.agent_run ?? "none")).toEqual([
      "r1",
      "none",
      "r2",
    ]);
    expect(a.events[1]?.[1].tags.ua).toBe("git");
  });
});

describe("denied git requests", () => {
  const gitLine = (repo: string, over: Record<string, unknown> = {}) =>
    line({
      kind: "git",
      route: "git",
      path: `/${repo}.git/info/refs`,
      ...over,
    });

  test("different repos share one fingerprint and message, repo kept as a tag", () => {
    const { events, report, advance } = setup();
    report(gitLine("acme/app"));
    advance(1000);
    report(gitLine("acme/other"));
    expect(events.map(([m]) => m)).toEqual([
      "credential broker denied: GET git",
      "credential broker denied: GET git",
    ]);
    expect(events.map(([, h]) => h.fingerprint)).toEqual([
      ["credential-broker", "git", "GET", "denied"],
      ["credential-broker", "git", "GET", "denied"],
    ]);
    expect(events.map(([, h]) => h.tags.path_pattern)).toEqual([
      "/acme/app.git/info/refs",
      "/acme/other.git/info/refs",
    ]);
  });

  test("the repeat window counts denials across repos", () => {
    const { events, report, advance } = setup();
    report(gitLine("acme/app"));
    report(gitLine("acme/other"));
    report(gitLine("example/tool", { path: "/example/tool.git/info/lfs" }));
    expect(events).toHaveLength(1);
    advance(1000);
    report(gitLine("acme/third"));
    expect(events[1]?.[1].tags.repeats_since_last).toBe("2");
  });

  test("route and method still separate groups", () => {
    const { events, report } = setup();
    report(gitLine("acme/app"));
    report(gitLine("acme/app", { method: "POST" }));
    report(gitLine("acme/app", { route: "git-two" }));
    expect(events).toHaveLength(3);
  });

  test("unavailable and error on a git route keep the path pattern", () => {
    for (const decision of ["unavailable", "error"]) {
      const { events, report } = setup();
      report(gitLine("acme/app", { decision }));
      report(gitLine("acme/other", { decision }));
      expect(events).toHaveLength(2);
      expect(events[0]?.[0]).toBe(
        `credential broker ${decision}: GET git /acme/app.git/info/refs`,
      );
      expect(events[0]?.[1].fingerprint).toContain("/acme/app.git/info/refs");
    }
  });

  test("non-git routes keep grouping by path pattern", () => {
    const { events, report } = setup();
    report(line({ path: "/repos/acme/app" }));
    report(line({ path: "/repos/acme/other" }));
    expect(events).toHaveLength(2);
    expect(events[0]?.[0]).toBe(
      "credential broker denied: GET api /repos/acme/app",
    );
    expect(events[0]?.[1].fingerprint).toEqual([
      "credential-broker",
      "api",
      "GET",
      "/repos/acme/app",
      "denied",
    ]);
  });

  test("failed signed pushes keep their grouping", () => {
    const { events, report } = setup();
    report(
      line({
        decision: "allowed",
        outcome: "failed",
        reason: "auth",
        route: null,
        path: "/_signed-push",
        method: "POST",
        target: "acme/app",
      }),
    );
    expect(events[0]?.[0]).toBe(
      "credential broker signed-push-failed: POST signed-push /_signed-push",
    );
    expect(events[0]?.[1].fingerprint).toEqual([
      "credential-broker",
      "signed-push",
      "POST",
      "/_signed-push",
      "signed-push-failed",
      "auth",
    ]);
  });

  test("no header, query or credential reaches the event", () => {
    const { events, report } = setup();
    report(
      gitLine("acme/app", {
        path: "/acme/app.git/info/refs?token=sekret-query",
        authorization: "Basic sekret-header",
        query: "service=sekret",
        credential: "sekret-cred",
      }),
    );
    expect(JSON.stringify(events)).not.toContain("sekret");
  });

  test("tags the error code without changing message or fingerprint", () => {
    const failed = { decision: "error", status: 502 };
    const plain = setup();
    plain.report(line(failed));
    const coded = setup();
    coded.report(line({ ...failed, errorCode: "ECONNRESET" }));
    const [message, hint] = coded.events[0] as Captured;
    expect(hint.tags.error_code).toBe("ECONNRESET");
    expect(message).toBe(plain.events[0]?.[0] as string);
    expect(hint.fingerprint).toEqual(plain.events[0]?.[1].fingerprint ?? []);
    expect(plain.events[0]?.[1].tags).not.toHaveProperty("error_code");
  });

  test("different error codes stay in one group", () => {
    const { events, report } = setup();
    report(line({ decision: "error", errorCode: "ECONNRESET" }));
    report(line({ decision: "error", errorCode: "ETIMEDOUT" }));
    expect(events).toHaveLength(1);
  });

  test("drops an error code outside the allowed charset or length", () => {
    for (const errorCode of ["has space", "a".repeat(65), "", 7]) {
      const { events, report } = setup();
      report(line({ decision: "error", errorCode }));
      expect(events[0]?.[1].tags).not.toHaveProperty("error_code");
    }
  });
});
