import { describe, expect, test } from "bun:test";
import { type AuditEventInput, AuditRecorder } from "./audit-recorder.ts";
import { FixedClock } from "./clock.ts";

const NOW = new Date("2026-12-07T00:00:00.000Z");

function event(over: Partial<AuditEventInput> = {}): AuditEventInput {
  return {
    actorKind: "admin",
    actorName: "alice",
    actorEmail: null,
    actorScope: "admin",
    action: "agent.update",
    targetType: "agent",
    targetId: "a1",
    agentId: "a1",
    accountId: null,
    outcome: "success",
    statusCode: 200,
    ip: "10.0.0.1",
    forwardedFor: null,
    userAgent: "ua",
    requestId: "req-1",
    detail: { ids: ["a1"] },
    ...over,
  };
}

function setup(createImpl?: (args: unknown) => Promise<unknown>) {
  const calls: string[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  const reported: unknown[] = [];
  const created: Array<{ data: Record<string, unknown> }> = [];
  const recorder = new AuditRecorder({
    prisma: {
      adminAuditEvent: {
        create: async (args: { data: Record<string, unknown> }) => {
          calls.push("insert");
          created.push(args);
          if (createImpl) return createImpl(args);
          return {};
        },
      },
    } as never,
    log: (l) => {
      calls.push("log");
      logs.push(l);
    },
    logError: (l) => errors.push(l),
    reporter: { captureException: (e) => reported.push(e) },
    clock: FixedClock(NOW),
  });
  return { recorder, calls, logs, errors, reported, created };
}

describe("AuditRecorder", () => {
  test("logs a structured line before inserting", async () => {
    const { recorder, calls, logs, created } = setup();
    await recorder.record(event());
    expect(calls).toEqual(["log", "insert"]);
    const line = JSON.parse(logs[0] as string);
    expect(line.action).toBe("agent.update");
    expect(line.requestId).toBe("req-1");
    expect(created[0]?.data.createdAt).toEqual(NOW);
    expect(created[0]?.data.detail).toEqual({ ids: ["a1"] });
  });

  test("insert failure logs an error, reports, and does not throw", async () => {
    const boom = new Error("db down");
    const { recorder, errors, reported } = setup(async () => {
      throw boom;
    });
    await expect(recorder.record(event())).resolves.toBeUndefined();
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("req-1");
    expect(reported.length).toBe(1);
    expect(reported[0]).not.toBe(boom);
  });

  test("insert failure logs and reports only error class and code, never the message", async () => {
    class FakeKnownRequestError extends Error {
      code = "P2000";
    }
    const UA = "fake-ua-sk-live-LEAKED";
    const FWD = "198.51.100.7, FAKE_KEY=leaked-value";
    const { recorder, errors, reported } = setup(async () => {
      throw new FakeKnownRequestError(
        `Invalid create() invocation: { userAgent: "${UA}", forwardedFor: "${FWD}" }`,
      );
    });
    await recorder.record(event({ userAgent: UA, forwardedFor: FWD }));
    const line = JSON.parse(errors[0] as string);
    expect(line).toEqual({
      event: "admin_audit_insert_failed",
      requestId: "req-1",
      errorClass: "FakeKnownRequestError",
      code: "P2000",
    });
    expect(reported.length).toBe(1);
    const rep = reported[0] as Error;
    expect(rep).toBeInstanceOf(Error);
    expect(rep.message).toBe(
      "admin audit insert failed: FakeKnownRequestError (P2000)",
    );
    const all = JSON.stringify([errors, rep.message, rep.stack]);
    expect(all).not.toContain("LEAKED");
    expect(all).not.toContain("leaked-value");
  });

  test("non-Error throw is reported as unknown", async () => {
    const { recorder, errors, reported } = setup(async () => {
      throw "raw string with FAKE_KEY=leaked-value";
    });
    await recorder.record(event());
    expect(JSON.parse(errors[0] as string)).toMatchObject({
      errorClass: "unknown",
      code: null,
    });
    expect(
      JSON.stringify([errors, (reported[0] as Error).message]),
    ).not.toContain("leaked-value");
  });

  test("synchronous insert throw is also contained", async () => {
    const { recorder, reported } = setup(() => {
      throw new Error("sync");
    });
    await expect(recorder.record(event())).resolves.toBeUndefined();
    expect(reported.length).toBe(1);
  });

  test("throwing logger and reporter never reach the caller", async () => {
    const recorder = new AuditRecorder({
      prisma: {
        adminAuditEvent: {
          create: async () => {
            throw new Error("db");
          },
        },
      } as never,
      log: () => {
        throw new Error("log");
      },
      logError: () => {
        throw new Error("logError");
      },
      reporter: {
        captureException: () => {
          throw new Error("report");
        },
      },
    });
    await expect(recorder.record(event())).resolves.toBeUndefined();
  });

  test("works without a reporter", async () => {
    const recorder = new AuditRecorder({
      prisma: {
        adminAuditEvent: {
          create: async () => {
            throw new Error("db");
          },
        },
      } as never,
      log: () => {},
      logError: () => {},
    });
    await expect(recorder.record(event())).resolves.toBeUndefined();
  });

  test("redaction: secret-looking values never reach log, error log or row", async () => {
    const SECRET_TOKEN = "sk-live-FAKE-token-9f8e7d";
    const SECRET_ENV = "hunter2-fake-env-value";
    const input = event({
      detail: {
        envKeys: ["API_KEY"],
        tokenId: "tok_1",
        // value-bearing extras a careless caller might pass
        token: SECRET_TOKEN,
        env: { API_KEY: SECRET_ENV },
        changed: {
          password: SECRET_ENV,
          description: `rotated ${SECRET_TOKEN}`,
          name: `API_KEY=${SECRET_ENV}`,
        },
      },
    } as never);
    for (const fail of [false, true]) {
      const { recorder, logs, errors, created } = setup(
        fail
          ? async () => {
              throw new Error("db");
            }
          : undefined,
      );
      await recorder.record(input);
      const all = JSON.stringify([logs, errors, created]);
      expect(all).not.toContain(SECRET_TOKEN);
      expect(all).not.toContain(SECRET_ENV);
      expect(all).toContain("API_KEY");
      expect(all).toContain("dropped");
      const line = JSON.parse(logs[0] as string);
      expect(line.detail.dropped).toEqual(
        expect.arrayContaining([
          "token",
          "env",
          "changed.password",
          "changed.description",
          "changed.name",
        ]),
      );
    }
  });
});
