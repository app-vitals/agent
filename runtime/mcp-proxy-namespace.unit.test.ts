import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  rewriteAllowedToolsToProxy,
  stripNonProxyMcpEntries,
} from "./mcp-proxy-namespace.ts";

describe("rewriteAllowedToolsToProxy", () => {
  test("moves mcp__x__* into the proxy namespace", () => {
    expect(rewriteAllowedToolsToProxy(["mcp__linear__*", "Bash"])).toEqual([
      "mcp__proxy__linear__*",
      "Bash",
    ]);
  });

  test("leaves proxy-namespaced entries untouched", () => {
    const tools = ["mcp__proxy__linear__*", "mcp__proxy__gh__list"];
    expect(rewriteAllowedToolsToProxy(tools)).toEqual(tools);
  });

  test("is idempotent and drops duplicates created by the rewrite", () => {
    const once = rewriteAllowedToolsToProxy([
      "mcp__linear__*",
      "mcp__proxy__linear__*",
    ]);
    expect(once).toEqual(["mcp__proxy__linear__*"]);
    expect(rewriteAllowedToolsToProxy(once)).toEqual(once);
  });
});

describe("stripNonProxyMcpEntries", () => {
  function setup(content: unknown): string {
    const p = join(mkdtempSync(join(tmpdir(), "strip-")), ".claude.json");
    writeFileSync(
      p,
      typeof content === "string" ? content : JSON.stringify(content),
    );
    return p;
  }

  test("removes non-proxy entries, logs names only, keeps the rest", () => {
    const p = setup({
      theme: "dark",
      mcpServers: {
        proxy: { type: "http", url: "http://127.0.0.1:1/mcp" },
        linear: { command: "x", args: ["--secret-arg"], env: { K: "sekret" } },
      },
    });
    const lines: string[] = [];
    expect(stripNonProxyMcpEntries(p, (l) => lines.push(l))).toEqual([
      "linear",
    ]);
    const out = JSON.parse(readFileSync(p, "utf8"));
    expect(out.theme).toBe("dark");
    expect(Object.keys(out.mcpServers)).toEqual(["proxy"]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("linear");
    expect(lines.join()).not.toContain("sekret");
    expect(lines.join()).not.toContain("secret-arg");
  });

  test("is idempotent", () => {
    const p = setup({ mcpServers: { a: {}, proxy: { type: "http" } } });
    expect(stripNonProxyMcpEntries(p, () => {})).toEqual(["a"]);
    const lines: string[] = [];
    expect(stripNonProxyMcpEntries(p, (l) => lines.push(l))).toEqual([]);
    expect(lines).toEqual([]);
  });

  test("no-ops on missing file, invalid JSON, or no mcpServers", () => {
    expect(
      stripNonProxyMcpEntries("/nonexistent/.claude.json", () => {}),
    ).toEqual([]);
    const bad = setup("{not json");
    expect(stripNonProxyMcpEntries(bad, () => {})).toEqual([]);
    expect(readFileSync(bad, "utf8")).toBe("{not json");
    expect(stripNonProxyMcpEntries(setup({ a: 1 }), () => {})).toEqual([]);
  });
});
