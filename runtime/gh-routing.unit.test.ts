import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildEnvGhRouting } from "@app-vitals/agent-lib/child-env";
import {
  applyGhRouting,
  GH_CONFIG_FILE,
  GH_HOSTS_FILE,
  writeGhConfig,
} from "./gh-routing.ts";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "gh-routing-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("writeGhConfig", () => {
  it("writes config.yml and hosts.yml pointing gh at the socket, with no token", () => {
    const configDir = join(tmp(), "gh-config");
    writeGhConfig({ configDir, socketPath: "/run/x/gh.sock" });
    const config = readFileSync(join(configDir, GH_CONFIG_FILE), "utf8");
    const hosts = readFileSync(join(configDir, GH_HOSTS_FILE), "utf8");
    expect(config).toContain("http_unix_socket: /run/x/gh.sock");
    expect(hosts).toContain("github.com:");
    expect(hosts).toContain("http_unix_socket: /run/x/gh.sock");
    expect(`${config}${hosts}`).not.toContain("oauth_token");
    expect(statSync(configDir).mode & 0o077).toBe(0);
  });

  it("rewrites a stale file", () => {
    const configDir = tmp();
    writeGhConfig({ configDir, socketPath: "/a/gh.sock" });
    writeGhConfig({ configDir, socketPath: "/b/gh.sock" });
    expect(readFileSync(join(configDir, GH_CONFIG_FILE), "utf8")).toContain(
      "/b/gh.sock",
    );
  });
});

describe("applyGhRouting", () => {
  function setup(socketExists = true) {
    const root = tmp();
    const socketPath = join(root, "run", "gh.sock");
    const configDir = join(root, "gh-config");
    const applied: Array<ChildEnvGhRouting | null> = [];
    const run = (routeName: string | null, port: number | null) =>
      applyGhRouting({
        routeName,
        port,
        configDir,
        socketPath,
        apply: (r) => applied.push(r),
        log: () => {},
        socketReady: () => socketExists,
      });
    return { configDir, applied, run };
  }

  it("routes gh while the broker serves a gh route", () => {
    const { configDir, applied, run } = setup();
    expect(run("gh", 3462)).toBe(true);
    expect(applied).toEqual([{ configDir }]);
    expect(existsSync(join(configDir, GH_CONFIG_FILE))).toBe(true);
  });

  it("clears routing and removes the config with no gh route or no broker", () => {
    const { configDir, applied, run } = setup();
    run("gh", 3462);
    run(null, 3462);
    run("gh", null);
    expect(applied).toEqual([{ configDir }, null, null]);
    expect(existsSync(join(configDir, GH_CONFIG_FILE))).toBe(false);
  });

  it("does not route gh while the socket is not listening", () => {
    const { applied, run } = setup(false);
    expect(run("gh", 3462)).toBe(false);
    expect(applied).toEqual([null]);
  });

  it("never throws", () => {
    expect(() =>
      applyGhRouting({
        routeName: "gh",
        port: 1,
        configDir: "/proc/nope/x",
        socketPath: "/s",
        apply: () => {},
        log: () => {},
        socketReady: () => true,
      }),
    ).not.toThrow();
  });
});
