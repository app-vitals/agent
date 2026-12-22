/**
 * Spawn env for plugin-manager subprocesses, shared by every runtime's manager.
 */
import type { RuntimeKind } from "../agent-run/types.ts";
import {
  RUNTIME_ONLY_ENV_VARS,
  RUNTIME_SCOPED_ENV_VARS,
} from "@app-vitals/agent-lib/child-env";

/**
 * Spawn env for `<cli> plugin ...` commands. Copies process.env at call time,
 * drops the runtime-only secrets, both agent API keys and the other runtime's
 * scoped credentials (the plugin commands need none of them), then layers
 * `extra` last. The runtime's own scoped vars stay: Codex needs CODEX_HOME to
 * find its state and CODEX_API_KEY to reach a private marketplace. Deliberately
 * not buildChildEnv, which maps the tools key and logs when it is absent.
 */
export function pluginEnv(
  extra: Record<string, string | undefined> = {},
  runtime: RuntimeKind = "claude",
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of RUNTIME_ONLY_ENV_VARS) delete env[key];
  delete env.SHIPWRIGHT_AGENT_API_KEY;
  delete env.SHIPWRIGHT_AGENT_TOOLS_API_KEY;
  const other = runtime === "claude" ? "codex" : "claude";
  for (const key of RUNTIME_SCOPED_ENV_VARS[other]) delete env[key];
  return { ...env, ...extra };
}
