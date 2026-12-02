import { describe, expect, test } from "bun:test";
import { makeProcessNonDumpable } from "@app-vitals/agent-runtime/process-hardening";

describe("makeProcessNonDumpable", () => {
  test("calls prctl(PR_SET_DUMPABLE=4, 0)", () => {
    const calls: Array<[number, number]> = [];
    makeProcessNonDumpable((o, a) => {
      calls.push([o, a]);
      return 0;
    }, "linux");
    expect(calls).toEqual([[4, 0]]);
  });

  test("throws on non-zero return", () => {
    expect(() => makeProcessNonDumpable(() => -1, "linux")).toThrow(
      /returned -1/,
    );
  });

  test("throws when the ffi call throws", () => {
    expect(() =>
      makeProcessNonDumpable(() => {
        throw new Error("no libc");
      }, "linux"),
    ).toThrow(/non-dumpable: no libc/);
  });

  test("is a no-op on non-Linux platforms", () => {
    let called = false;
    const prctl = () => {
      called = true;
      return -1;
    };
    expect(() => makeProcessNonDumpable(prctl, "darwin")).not.toThrow();
    expect(called).toBe(false);
  });

  test.skipIf(process.platform !== "linux")(
    "uses the real prctl when none is injected",
    () => {
      // Real libc call: marks this test process non-dumpable (idempotent, harmless).
      expect(() => makeProcessNonDumpable()).not.toThrow();
    },
  );
});
