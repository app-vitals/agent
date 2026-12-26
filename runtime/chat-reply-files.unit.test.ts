import { describe, expect, it } from "bun:test";
import { isInsideDir } from "./chat-reply-files.ts";

describe("isInsideDir", () => {
  it("accepts the root and paths beneath it", () => {
    expect(isInsideDir("/ws", "/ws")).toBe(true);
    expect(isInsideDir("/ws", "/ws/a/b.txt")).toBe(true);
  });
  it("rejects parents, siblings and traversal", () => {
    expect(isInsideDir("/ws", "/")).toBe(false);
    expect(isInsideDir("/ws", "/ws-other/a.txt")).toBe(false);
    expect(isInsideDir("/ws", "/ws/../etc/passwd")).toBe(false);
    expect(isInsideDir("/ws", "/etc/passwd")).toBe(false);
  });
});
