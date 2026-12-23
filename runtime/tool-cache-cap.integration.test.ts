import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionActivity } from "./session-activity.ts";
import { runToolCacheCap } from "./tool-cache-cap.ts";

let home: string;
afterEach(() => {
  try {
    for (const p of [join(home, "go", "pkg", "mod", "ro")]) {
      if (existsSync(p)) chmodSync(p, 0o755);
    }
  } catch {}
  rmSync(home, { recursive: true, force: true });
});

function fill(path: string, bytes: number) {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "blob"), Buffer.alloc(bytes, 1));
}

describe("runToolCacheCap", () => {
  test("clears largest caches first, incl. read-only go files; leaves mise", async () => {
    home = mkdtempSync(join(tmpdir(), "tcc-"));
    fill(join(home, "cache", "npm"), 20_000);
    fill(join(home, "cache", "bun"), 5_000);
    fill(join(home, "mise", "installs", "node"), 50_000);
    const mod = join(home, "go", "pkg", "mod");
    fill(join(mod, "ro", "sub"), 100_000);
    chmodSync(join(mod, "ro", "sub", "blob"), 0o444);
    chmodSync(join(mod, "ro", "sub"), 0o555);
    chmodSync(join(mod, "ro"), 0o555);

    const result = await runToolCacheCap({
      agentHome: home,
      maxBytes: 30_000,
      activity: createSessionActivity(),
      log: () => {},
      env: { GOMODCACHE: mod },
    });

    expect(result.cleared).toContain(mod);
    expect(existsSync(join(mod, "ro"))).toBe(false);
    expect(existsSync(mod)).toBe(true); // recreated empty
    expect(existsSync(join(home, "cache", "npm", "blob"))).toBe(false);
    expect(existsSync(join(home, "cache", "bun", "blob"))).toBe(true);
    expect(existsSync(join(home, "mise", "installs", "node", "blob"))).toBe(
      true,
    );
    expect(result.failed).toEqual([]);
  });

  test("under budget touches nothing", async () => {
    home = mkdtempSync(join(tmpdir(), "tcc-"));
    fill(join(home, "cache", "npm"), 1_000);
    const result = await runToolCacheCap({
      agentHome: home,
      maxBytes: 10_000_000,
      activity: createSessionActivity(),
      log: () => {},
      env: {},
    });
    expect(result.cleared).toEqual([]);
    expect(existsSync(join(home, "cache", "npm", "blob"))).toBe(true);
  });
});
