import { describe, expect, test } from "bun:test";
import { createSessionActivity } from "./session-activity.ts";

describe("session activity", () => {
  test("counts sessions and release is idempotent", async () => {
    const a = createSessionActivity();
    const r1 = await a.beginSession();
    const r2 = await a.beginSession();
    expect(a.activeCount()).toBe(2);
    r1();
    r1();
    expect(a.activeCount()).toBe(1);
    r2();
    expect(a.activeCount()).toBe(0);
  });

  test("exclusive section is refused while a session runs", async () => {
    const a = createSessionActivity();
    const release = await a.beginSession();
    expect(a.tryBeginExclusive()).toBeNull();
    release();
    const exclusive = a.tryBeginExclusive();
    expect(exclusive).not.toBeNull();
    expect(a.tryBeginExclusive()).toBeNull();
    exclusive?.();
  });

  test("a session starting during an exclusive section waits for it", async () => {
    const a = createSessionActivity();
    const exclusive = a.tryBeginExclusive();
    let started = false;
    const pending = a.beginSession().then((r) => {
      started = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toBe(false);
    expect(a.activeCount()).toBe(0);
    exclusive?.();
    const release = await pending;
    expect(started).toBe(true);
    expect(a.activeCount()).toBe(1);
    release();
  });
});
