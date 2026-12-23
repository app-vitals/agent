/**
 * runtime/codex-config.ts
 *
 * Writes `$CODEX_HOME/config.toml` for headless Codex runs: registers the
 * loopback MCP proxy as `[mcp_servers.proxy]`, raises `project_doc_max_bytes`
 * and sets the provider defaults a run with no TTY needs.
 *
 * The file is parsed, merged and re-rendered so keys the operator added are
 * kept (comments are not). It is written only when the rendered text differs
 * from what is on disk, so a restart with the same proxy URL touches nothing.
 * An existing file that is not valid TOML is left untouched and the write
 * throws.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Codex's default `project_doc_max_bytes` is 32 KiB; AGENTS.md can exceed it. */
export const CODEX_PROJECT_DOC_MAX_BYTES: number = 65536;

/** Defaults a headless run needs; an operator-set value for these wins. */
export const CODEX_HEADLESS_DEFAULTS: Readonly<Record<string, string>> = {
  approval_policy: "never",
  model_provider: "openai",
};

type TomlTable = Record<string, unknown>;

const isTable = (v: unknown): v is TomlTable =>
  typeof v === "object" &&
  v !== null &&
  !Array.isArray(v) &&
  !(v instanceof Date);

// ─── TOML rendering ───────────────────────────────────────────────────────────

const BARE_KEY = /^[A-Za-z0-9_-]+$/;
const renderKey = (k: string): string =>
  BARE_KEY.test(k) ? k : JSON.stringify(k);

function renderValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (typeof v === "boolean") return String(v);
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return `[${v.map(renderValue).join(", ")}]`;
  if (isTable(v)) {
    const parts = Object.entries(v).map(
      ([k, x]) => `${renderKey(k)} = ${renderValue(x)}`,
    );
    return `{ ${parts.join(", ")} }`;
  }
  throw new Error(`codex-config: cannot render ${typeof v} value as TOML`);
}

const isTableArray = (v: unknown): v is TomlTable[] =>
  Array.isArray(v) && v.length > 0 && v.every(isTable);

function renderTable(path: string[], table: TomlTable, out: string[]): void {
  const entries = Object.entries(table);
  const scalars = entries.filter(([, v]) => !isTable(v) && !isTableArray(v));
  if (path.length > 0 && (scalars.length > 0 || entries.length === 0)) {
    out.push(`[${path.map(renderKey).join(".")}]`);
  }
  for (const [k, v] of scalars) out.push(`${renderKey(k)} = ${renderValue(v)}`);
  if (scalars.length > 0 || path.length > 0) out.push("");
  for (const [k, v] of entries) {
    if (isTable(v)) renderTable([...path, k], v, out);
    else if (isTableArray(v)) {
      for (const item of v) {
        out.push(`[[${[...path, k].map(renderKey).join(".")}]]`);
        for (const [ik, iv] of Object.entries(item)) {
          out.push(`${renderKey(ik)} = ${renderValue(iv)}`);
        }
        out.push("");
      }
    }
  }
}

/** Renders a parsed config as TOML: top-level scalars, then tables. */
export function renderToml(config: TomlTable): string {
  const out: string[] = [];
  renderTable([], config, out);
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.length === 0 ? "" : `${out.join("\n")}\n`;
}

// ─── Merge ────────────────────────────────────────────────────────────────────

/**
 * Returns `existing` (the current file text, or null) with the managed keys
 * set: `project_doc_max_bytes` and `mcp_servers.proxy` always, the headless
 * defaults only when absent. Throws when `existing` is not a TOML table.
 */
export function renderCodexConfig(
  existing: string | null,
  proxyUrl: string,
): string {
  let config: TomlTable = {};
  if (existing !== null && existing.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = Bun.TOML.parse(existing);
    } catch {
      throw new Error(
        "codex-config: config.toml is not valid TOML; not registering the proxy",
      );
    }
    if (!isTable(parsed)) {
      throw new Error("codex-config: config.toml is not a TOML table");
    }
    config = parsed;
  }
  for (const [k, v] of Object.entries(CODEX_HEADLESS_DEFAULTS)) {
    if (!(k in config)) config[k] = v;
  }
  config.project_doc_max_bytes = CODEX_PROJECT_DOC_MAX_BYTES;
  const servers = isTable(config.mcp_servers) ? config.mcp_servers : {};
  config.mcp_servers = { ...servers, proxy: { url: proxyUrl } };
  return renderToml(config);
}

/**
 * Writes `<codexHome>/config.toml` for the proxy at `proxyUrl` (same-directory
 * temp file, then rename). Returns true when the file changed.
 */
export function writeCodexConfig(
  configPath: string,
  proxyUrl: string,
): boolean {
  let current: string | null = null;
  try {
    current = readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const next = renderCodexConfig(current, proxyUrl);
  if (next === current) return false;
  const tmp = join(
    dirname(configPath),
    `.config.toml.codex-config-${process.pid}-${Date.now()}.tmp`,
  );
  writeFileSync(tmp, next, { mode: 0o600 });
  renameSync(tmp, configPath);
  return true;
}
