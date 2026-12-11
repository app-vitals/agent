import { describe, expect, test } from "bun:test";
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
});
