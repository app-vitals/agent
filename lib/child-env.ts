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

/**
 * Vars only the runtime consumes: credentials for the runtime's own Slack,
 * GitHub App and voice integrations, plus the Sentry client DSN. Never passed
 * to a child. Entries are secret-shaped (and so also in SECRET_ENV_VARS)
 * except SENTRY_DSN, a client DSN that is not secret but must not let a spawned
 * session (or any `bun test` it runs) build a real Sentry client.
 */
export const RUNTIME_ONLY_ENV_VARS = [
  // Legacy GitHub App env keys: no longer read (Apps come from the config
  // bundle), kept only to strip any leftover value from a child's env.
  "GH_APP_PRIVATE_KEY",
  "GH_APP_CLIENT_SECRET",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_SIGNING_SECRET",
  "SLACK_CLIENT_SECRET",
  "SENTRY_DSN",
  "GROQ_API_KEY",
  "ELEVENLABS_API_KEY",
] as const satisfies readonly (SecretEnvVar | "SENTRY_DSN")[];

/**
 * Secrets that pass through to the child. Some the child uses directly (skills,
 * the claude CLI itself). The rest belong to the admin, chat or task-store
 * services: the platform never writes them onto an agent, so one present on an
 * agent was set there on purpose by an operator and is kept.
 */
export const CHILD_ALLOWED_SECRET_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GH_TOKEN",
  "SHIPWRIGHT_AGENT_API_KEY",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  "SHIPWRIGHT_CHAT_SERVICE_TOKEN",
  // The shipped shipwright task-store skill still mints scoped tokens with
  // this admin token.
  "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
  // Service-side secrets, never provisioned onto an agent (operator-set only).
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

/**
 * Secrets the child receives under a different name. The tools-kind token is
 * handed to the child as SHIPWRIGHT_AGENT_API_KEY (the name skills read), and
 * the tools variable itself is not passed on. The runtime keeps the pod's own
 * SHIPWRIGHT_AGENT_API_KEY for its admin calls.
 */
export const MAPPED_ENV_VARS = [
  "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
] as const satisfies readonly SecretEnvVar[];

const TOOLS_KEY = "SHIPWRIGHT_AGENT_TOOLS_API_KEY";
const AGENT_KEY = "SHIPWRIGHT_AGENT_API_KEY";

let warnedMissingToolsKey = false;

/** Test hook: re-arm the once-per-process missing-key error. */
export function resetChildEnvWarning(): void {
  warnedMissingToolsKey = false;
}

/**
 * Copy `env`, drop every runtime-only key, map the tools token onto
 * SHIPWRIGHT_AGENT_API_KEY, then layer `extra` last so a per-run override
 * still wins.
 *
 * Fails closed: with no tools token the child gets no SHIPWRIGHT_AGENT_API_KEY
 * at all (the runtime token never reaches the model's process) and one error is
 * logged per process.
 */
export function buildChildEnv(
  env: Record<string, string | undefined>,
  extra?: Record<string, string>,
): Record<string, string | undefined> {
  const child: Record<string, string | undefined> = { ...env };
  for (const key of RUNTIME_ONLY_ENV_VARS) delete child[key];
  const toolsKey = child[TOOLS_KEY];
  delete child[TOOLS_KEY];
  if (toolsKey) {
    child[AGENT_KEY] = toolsKey;
  } else {
    delete child[AGENT_KEY];
    if (!warnedMissingToolsKey) {
      warnedMissingToolsKey = true;
      console.error(
        `[child-env] ${TOOLS_KEY} is not set; the child gets no ${AGENT_KEY}`,
      );
    }
  }
  return { ...child, ...extra };
}
