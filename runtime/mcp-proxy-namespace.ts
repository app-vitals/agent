/**
 * Moves an agent onto the proxy's MCP namespace: allowedTools entries for a
 * backend `x` become `mcp__proxy__x__*`, and every MCP entry in
 * `~/.claude.json` other than the proxy is removed (operators must have
 * re-entered such servers in the admin app first).
 */
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

// Same value as MCP_PROXY_ENTRY_NAME in mcp-proxy-supervisor.ts (not imported:
// the supervisor imports this module).
const MCP_PROXY_ENTRY_NAME = "proxy";

const MCP_PREFIX = "mcp__";
const PROXY_PREFIX = `${MCP_PREFIX}${MCP_PROXY_ENTRY_NAME}__`;

/**
 * `mcp__{x}__...` becomes `mcp__proxy__{x}__...`. Entries already in the proxy
 * namespace, the bare `mcp__proxy` form, and non-MCP entries are untouched.
 * Idempotent; duplicates produced by the rewrite are dropped, order is kept.
 */
export function rewriteAllowedToolsToProxy(tools: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    let next = tool;
    if (
      tool.startsWith(MCP_PREFIX) &&
      !tool.startsWith(PROXY_PREFIX) &&
      tool !== `${MCP_PREFIX}${MCP_PROXY_ENTRY_NAME}`
    ) {
      next = `${PROXY_PREFIX}${tool.slice(MCP_PREFIX.length)}`;
    }
    if (seen.has(next)) continue;
    seen.add(next);
    out.push(next);
  }
  return out;
}

function resolveWriteTarget(path: string): string {
  let current = path;
  for (let i = 0; i < 16; i++) {
    try {
      if (!lstatSync(current).isSymbolicLink()) return current;
    } catch {
      return current;
    }
    current = resolve(dirname(current), readlinkSync(current));
  }
  throw new Error("mcp-proxy: too many symlinks at the Claude config path");
}

/**
 * Removes every `mcpServers` entry except `proxy` from Claude's user config
 * and logs each removed name (never its env, args or url). Returns the removed
 * names. A missing file, no `mcpServers`, or an unparseable file is a no-op.
 */
export function stripNonProxyMcpEntries(
  claudeJsonPath: string,
  log: (line: string) => void = console.log,
): string[] {
  const target = resolveWriteTarget(claudeJsonPath);
  let raw: string;
  try {
    raw = readFileSync(target, "utf8");
  } catch {
    return [];
  }
  let config: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return [];
    config = parsed as Record<string, unknown>;
  } catch {
    return [];
  }
  const servers = config.mcpServers;
  if (typeof servers !== "object" || servers === null || Array.isArray(servers))
    return [];

  const kept: Record<string, unknown> = {};
  const removed: string[] = [];
  for (const [name, value] of Object.entries(servers)) {
    if (name === MCP_PROXY_ENTRY_NAME) kept[name] = value;
    else removed.push(name);
  }
  if (removed.length === 0) return [];

  config.mcpServers = kept;
  const tmp = join(
    dirname(target),
    `.claude.json.mcp-strip-${process.pid}-${Date.now()}.tmp`,
  );
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, target);
  for (const name of removed) {
    log(`[mcp-proxy] removed non-proxy MCP server from Claude config: ${name}`);
  }
  return removed;
}
