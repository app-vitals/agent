import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_PROJECT_DOC_MAX_BYTES,
  renderCodexConfig,
  renderToml,
  writeCodexConfig,
} from "./codex-config.ts";

const URL_A = "http://127.0.0.1:4100/mcp";
const URL_B = "http://127.0.0.1:4200/mcp";

let dir: string;
let path: string;
beforeEach(() => {
  dir = join(
    tmpdir(),
    `codex-config-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  path = join(dir, "config.toml");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const parse = (s: string) => Bun.TOML.parse(s) as Record<string, unknown>;

describe("renderCodexConfig", () => {
  it("renders the proxy entry, doc limit and headless defaults as valid TOML", () => {
    const cfg = parse(renderCodexConfig(null, URL_A));
    expect(cfg).toEqual({
      approval_policy: "never",
      model_provider: "openai",
      project_doc_max_bytes: CODEX_PROJECT_DOC_MAX_BYTES,
      mcp_servers: { proxy: { url: URL_A } },
    });
    expect(CODEX_PROJECT_DOC_MAX_BYTES).toBe(65536);
  });

  it("keeps unknown keys, other servers and operator-set defaults", () => {
    const existing = [
      'model = "gpt-x"',
      'model_provider = "azure"',
      "",
      "[mcp_servers.other]",
      'command = "run-it"',
      'args = ["--a", "b"]',
      "",
      "[mcp_servers.other.env]",
      'KEY = "v"',
      "",
      "[mcp_servers.proxy]",
      'url = "http://stale/mcp"',
      "",
      "[profiles.fast]",
      "model_reasoning_effort = 'low'",
      "",
    ].join("\n");
    const cfg = parse(renderCodexConfig(existing, URL_B));
    expect(cfg.model).toBe("gpt-x");
    expect(cfg.model_provider).toBe("azure");
    expect(cfg.profiles).toEqual({ fast: { model_reasoning_effort: "low" } });
    expect(cfg.mcp_servers).toEqual({
      other: {
        command: "run-it",
        args: ["--a", "b"],
        env: { KEY: "v" },
      },
      proxy: { url: URL_B },
    });
  });

  it("overrides a wrong project_doc_max_bytes", () => {
    const cfg = parse(renderCodexConfig("project_doc_max_bytes = 1\n", URL_A));
    expect(cfg.project_doc_max_bytes).toBe(65536);
  });

  it("throws on invalid TOML", () => {
    expect(() => renderCodexConfig("not = [valid", URL_A)).toThrow(
      /not valid TOML/,
    );
  });

  it("is a fixed point: rendering its own output changes nothing", () => {
    const once = renderCodexConfig(null, URL_A);
    expect(renderCodexConfig(once, URL_A)).toBe(once);
  });
});

describe("renderToml", () => {
  it("round-trips scalars, quoted keys, arrays and arrays of tables", () => {
    const input = {
      a: 1,
      b: 'q"uote\\',
      c: true,
      d: [1, 2],
      "odd key": { "x.y": "z" },
      items: [{ n: 1 }, { n: 2 }],
    };
    expect(parse(renderToml(input))).toEqual(input);
  });
});

describe("writeCodexConfig", () => {
  it("creates the file with 0600 and reports a change", () => {
    expect(writeCodexConfig(path, URL_A)).toBe(true);
    expect(parse(readFileSync(path, "utf8")).mcp_servers).toEqual({
      proxy: { url: URL_A },
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("writes only when changed (same URL twice is a no-op)", () => {
    writeCodexConfig(path, URL_A);
    const before = statSync(path).mtimeMs;
    expect(writeCodexConfig(path, URL_A)).toBe(false);
    expect(statSync(path).mtimeMs).toBe(before);
    expect(writeCodexConfig(path, URL_B)).toBe(true);
    expect(readFileSync(path, "utf8")).toContain(URL_B);
  });

  it("preserves user keys when rewriting for a new URL", () => {
    writeFileSync(path, 'model = "gpt-x"\n');
    writeCodexConfig(path, URL_A);
    writeCodexConfig(path, URL_B);
    const cfg = parse(readFileSync(path, "utf8"));
    expect(cfg.model).toBe("gpt-x");
    expect(cfg.mcp_servers).toEqual({ proxy: { url: URL_B } });
  });

  it("leaves an invalid file untouched and leaves no temp file", () => {
    writeFileSync(path, "not = [valid");
    expect(() => writeCodexConfig(path, URL_A)).toThrow();
    expect(readFileSync(path, "utf8")).toBe("not = [valid");
    expect(readdirSync(dir)).toEqual(["config.toml"]);
  });
});
