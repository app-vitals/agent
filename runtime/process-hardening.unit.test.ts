import { describe, expect, test } from "bun:test";
import {
  hardenBrokerProcess,
  isProcessLockedDown,
  makeProcessNonDumpable,
} from "@app-vitals/agent-runtime/process-hardening";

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

describe("isProcessLockedDown", () => {
  const stat = (uid: number) => () => ({ uid });

  test("true when the pid's environ is not owned by us", () => {
    expect(
      isProcessLockedDown(42, { platform: "linux", uid: 1000, stat: stat(0) }),
    ).toBe(true);
  });

  test("false when we own the pid's environ (still dumpable)", () => {
    expect(
      isProcessLockedDown(42, {
        platform: "linux",
        uid: 1000,
        stat: stat(1000),
      }),
    ).toBe(false);
  });

  test("false when the pid cannot be inspected", () => {
    expect(
      isProcessLockedDown(42, {
        platform: "linux",
        uid: 1000,
        stat: () => {
          throw new Error("ENOENT");
        },
      }),
    ).toBe(false);
  });

  test("true for root and off Linux, where the check does not apply", () => {
    expect(
      isProcessLockedDown(42, { platform: "linux", uid: 0, stat: stat(0) }),
    ).toBe(true);
    expect(
      isProcessLockedDown(42, {
        platform: "darwin",
        uid: 1000,
        stat: stat(1000),
      }),
    ).toBe(true);
  });
});

describe("hardenBrokerProcess", () => {
  test("off Linux: warns once that the token is unprotected and does not throw", () => {
    const warnings: string[] = [];
    hardenBrokerProcess({ platform: "darwin", warn: (m) => warnings.push(m) });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/not protected/);
  });

  test("on Linux: hardens through prctl and logs no warning", () => {
    const calls: Array<[number, number]> = [];
    const warnings: string[] = [];
    hardenBrokerProcess({
      platform: "linux",
      prctl: (o, a) => {
        calls.push([o, a]);
        return 0;
      },
      warn: (m) => warnings.push(m),
    });
    expect(calls).toEqual([[4, 0]]);
    expect(warnings).toEqual([]);
  });

  test("on Linux: a failed prctl still throws", () => {
    expect(() =>
      hardenBrokerProcess({
        platform: "linux",
        prctl: () => -1,
        warn: () => {},
      }),
    ).toThrow(/returned -1/);
  });
});
