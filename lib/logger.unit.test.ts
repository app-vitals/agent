import { afterEach, describe, expect, test } from "bun:test";
import { createLogger } from "./logger.ts";

function capture(): {
  lines: () => Record<string, unknown>[];
  write: (s: string) => void;
} {
  const out: string[] = [];
  return {
    write: (s: string) => {
      out.push(s);
    },
    lines: () => out.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

describe("createLogger", () => {
  test("emits JSON with level label, component and message", () => {
    const sink = capture();
    createLogger({ component: "unit", destination: sink }).info(
      { taskId: "t1" },
      "hello",
    );
    const [line] = sink.lines();
    expect(line).toMatchObject({
      level: "info",
      component: "unit",
      taskId: "t1",
      msg: "hello",
    });
    expect(typeof line?.time).toBe("string");
  });

  test("respects level", () => {
    const sink = capture();
    const log = createLogger({ level: "warn", destination: sink });
    log.info("skip");
    log.warn("keep");
    expect(sink.lines().map((l) => l.msg)).toEqual(["keep"]);
  });

  test("redacts credential fields", () => {
    const sink = capture();
    createLogger({ destination: sink }).info(
      { token: "abc", headers: { authorization: "Bearer x" } },
      "req",
    );
    const [line] = sink.lines();
    expect(line?.token).toBe("[REDACTED]");
    expect(
      (line?.headers as Record<string, unknown> | undefined)?.authorization,
    ).toBe("[REDACTED]");
  });

  describe("level resolution", () => {
    const original = process.env.LOG_LEVEL;
    afterEach(() => {
      if (original === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = original;
    });

    test("falls back to info for empty or unknown level instead of throwing", () => {
      for (const level of ["", "verbose"]) {
        const sink = capture();
        const log = createLogger({ level, destination: sink });
        expect(log.level).toBe("info");
        log.debug("skip");
        log.info("keep");
        expect(sink.lines().map((l) => l.msg)).toEqual(["keep"]);
      }
    });

    test("uses LOG_LEVEL when no level option is given", () => {
      process.env.LOG_LEVEL = "error";
      expect(createLogger({ destination: capture() }).level).toBe("error");
    });

    test("falls back to info for an empty or unknown LOG_LEVEL", () => {
      for (const env of ["", "loud"]) {
        process.env.LOG_LEVEL = env;
        expect(createLogger({ destination: capture() }).level).toBe("info");
      }
    });

    test("accepts silent", () => {
      expect(
        createLogger({ level: "silent", destination: capture() }).level,
      ).toBe("silent");
    });
  });

  test("redacts nested and additional credential fields", () => {
    const sink = capture();
    createLogger({ destination: sink }).info(
      {
        req: {
          headers: {
            authorization: "Bearer x",
            cookie: "c",
            "set-cookie": "s",
            accept: "json",
          },
        },
        config: { auth: { token: "t" } },
        apiKey: "k",
        client: { access_token: "a" },
      },
      "req",
    );
    const [line] = sink.lines() as [
      {
        req: { headers: Record<string, string> };
        config: { auth: { token: string } };
        apiKey: string;
        client: { access_token: string };
      },
    ];
    expect(line.req.headers).toEqual({
      authorization: "[REDACTED]",
      cookie: "[REDACTED]",
      "set-cookie": "[REDACTED]",
      accept: "json",
    });
    expect(line.config.auth.token).toBe("[REDACTED]");
    expect(line.apiKey).toBe("[REDACTED]");
    expect(line.client.access_token).toBe("[REDACTED]");
  });

  test("redacts the remaining secret keys and nested paths", () => {
    const sink = capture();
    createLogger({ destination: sink }).info(
      {
        password: "p",
        secret: "s",
        cookie: "c",
        user: { password: "up" },
        res: {
          headers: { authorization: "Bearer y", "set-cookie": "rs" },
        },
        config: { auth: { password: "cp" } },
        x: { "set-cookie": "s" },
      },
      "res",
    );
    const [line] = sink.lines() as [
      {
        password: string;
        secret: string;
        cookie: string;
        user: { password: string };
        res: { headers: Record<string, string> };
        config: { auth: { password: string } };
        x: Record<string, string>;
      },
    ];
    expect(line.password).toBe("[REDACTED]");
    expect(line.secret).toBe("[REDACTED]");
    expect(line.cookie).toBe("[REDACTED]");
    expect(line.user.password).toBe("[REDACTED]");
    expect(line.res.headers).toEqual({
      authorization: "[REDACTED]",
      "set-cookie": "[REDACTED]",
    });
    expect(line.config.auth.password).toBe("[REDACTED]");
    expect(line.x["set-cookie"]).toBe("[REDACTED]");
  });
});
