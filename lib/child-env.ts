/**
 * lib/child-env.ts
 * Env filter for processes the runtime spawns on the model's behalf (the
 * `claude -p` CLI and cron preChecks). The runtime's process.env holds every
 * secret the config sync copied in; the child only needs the ones skills use.
 *
 * Denylist, not allowlist: operators define arbitrary per-agent env vars that
 * skills read directly, and an allowlist would silently break them.
 */

import type { SECRET_ENV_VARS } from "./secret-env-vars.ts";

type SecretEnvVar = (typeof SECRET_ENV_VARS)[number];

/** Secrets only the runtime (or the services it talks to) consumes. Never passed to a child. */
export const RUNTIME_ONLY_ENV_VARS = [
  "GH_APP_PRIVATE_KEY",
  "GH_APP_CLIENT_SECRET",
  "SLACK_SIGNING_SECRET",
  "SLACK_APP_TOKEN",
  "SLACK_CLIENT_SECRET",
  "SLACK_ADMIN_TOKEN",
  "SHIPWRIGHT_ADMIN_API_KEYS",
  "SHIPWRIGHT_ENCRYPTION_KEY",
  "SHIPWRIGHT_SESSION_SECRET",
  "SHIPWRIGHT_ADMIN_VAPID_PRIVATE_KEY",
  "SHIPWRIGHT_ADMIN_PUSH_WEBHOOK_TOKEN",
  "SHIPWRIGHT_CHAT_PUSH_WEBHOOK_TOKEN",
  "SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN",
  "GOOGLE_CLIENT_SECRET",
] as const satisfies readonly SecretEnvVar[];

/** Secrets the child legitimately uses (skills, the claude CLI itself). Kept in the child env. */
export const CHILD_ALLOWED_SECRET_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GH_TOKEN",
  "SLACK_BOT_TOKEN",
  "SHIPWRIGHT_AGENT_API_KEY",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  "SHIPWRIGHT_CHAT_SERVICE_TOKEN",
  // The shipped shipwright task-store skill still mints scoped tokens with
  // this admin token. Move it back to RUNTIME_ONLY_ENV_VARS once that skill
  // stops using it (follow-up).
  "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
] as const satisfies readonly SecretEnvVar[];

/**
 * Copy `env`, drop every runtime-only key, then layer `extra` last so a
 * per-run override still wins.
 */
export function buildChildEnv(
  env: Record<string, string | undefined>,
  extra?: Record<string, string>,
): Record<string, string | undefined> {
  const child: Record<string, string | undefined> = { ...env };
  for (const key of RUNTIME_ONLY_ENV_VARS) delete child[key];
  return { ...child, ...extra };
}
