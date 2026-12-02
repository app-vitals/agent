import { describe, expect, test } from "bun:test";
import { makeProcessNonDumpable } from "@app-vitals/agent-runtime/process-hardening";

describe("makeProcessNonDumpable", () => {
  test("calls prctl(PR_SET_DUMPABLE=4, 0)", () => {
    const calls: Array<[number, number]> = [];
    makeProcessNonDumpable((o, a) => {
      calls.push([o, a]);
      return 0;
    });
    expect(calls).toEqual([[4, 0]]);
  });

  test("throws on non-zero return", () => {
    expect(() => makeProcessNonDumpable(() => -1)).toThrow(/returned -1/);
  });

  test("throws when the ffi call throws", () => {
    expect(() =>
      makeProcessNonDumpable(() => {
        throw new Error("no libc");
      }),
    ).toThrow(/non-dumpable: no libc/);
  });
});
