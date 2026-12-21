/**
 * Detects the active runtime's CLI version once at startup so /health and the
 * context stamp report the CLI that actually drives runs. Fail-soft like the
 * Claude probe: any failure resolves to "unknown".
 */
import type { RuntimeKind } from "./agent-run/types.ts";
import {
  detectClaudeCodeVersion,
  parseClaudeVersion,
  UNKNOWN_CLAUDE_CODE_VERSION,
} from "./claude-version.ts";

export const UNKNOWN_CLI_VERSION: string = UNKNOWN_CLAUDE_CODE_VERSION;

const CLI_VERSION_TIMEOUT_MS = 5_000;

type VersionExec = (cmd: string[]) => Promise<string>;

/** Extracts the semver from `codex --version` output (e.g. "codex-cli 0.77.0"). */
export const parseCodexVersion: (output: string) => string | null =
  parseClaudeVersion;

export async function detectRuntimeCliVersion(
  runtime: RuntimeKind,
  exec: VersionExec,
  timeoutMs: number = CLI_VERSION_TIMEOUT_MS,
): Promise<string> {
  if (runtime === "claude") return detectClaudeCodeVersion(exec, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const output = await Promise.race([
      exec(["codex", "--version"]).catch(() => null),
      timeout,
    ]);
    if (output === null) return UNKNOWN_CLI_VERSION;
    return parseCodexVersion(output) ?? UNKNOWN_CLI_VERSION;
  } catch {
    return UNKNOWN_CLI_VERSION;
  } finally {
    clearTimeout(timer);
  }
}
