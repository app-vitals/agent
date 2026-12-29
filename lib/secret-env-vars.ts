/**
 * lib/secret-env-vars.ts
 * Canonical list of well-known secret-shaped env var names used by the
 * shipwright-agent framework. Shared by Sentry log/event scrubbing
 * (lib/sentry.ts) and by admin's agent env storage (marks these keys as
 * `secret` so they're masked in GET /agents/:id/envs responses).
 */

/** Secret-shaped env var names, redacted/masked wherever their value is currently set. */
// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const SECRET_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  // Legacy GitHub App env keys: no longer read or written (Apps live in the
  // AgentGitHubApp table), kept so any leftover row is still masked/scrubbed.
  "GH_APP_PRIVATE_KEY",
  "GH_APP_CLIENT_SECRET",
  "GH_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_SIGNING_SECRET",
  "SLACK_CLIENT_SECRET",
  "SLACK_ADMIN_TOKEN",
  "SHIPWRIGHT_AGENT_API_KEY",
  // Tools-kind agent token minted by admin and stored in the runtime-only
  // record; a leftover bundle copy is still masked.
  "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
  "SHIPWRIGHT_CHAT_SERVICE_TOKEN",
  "SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN",
  "SHIPWRIGHT_ADMIN_API_KEYS",
  "SHIPWRIGHT_SESSION_SECRET",
  "SHIPWRIGHT_ENCRYPTION_KEY",
  // VAPID private key for Web Push (RFC 8292). The PUBLIC key is NOT secret —
  // it's sent to the browser — so only the private key is listed here.
  "SHIPWRIGHT_ADMIN_VAPID_PRIVATE_KEY",
  // Shared token the chat service presents to admin's push-notify webhook so
  // an unauthenticated caller can't trigger notifications.
  "SHIPWRIGHT_ADMIN_PUSH_WEBHOOK_TOKEN",
  // Bearer token the chat service presents to admin's push-notify webhook
  // when firing outbound reply notifications. Same shared-secret value as
  // SHIPWRIGHT_ADMIN_PUSH_WEBHOOK_TOKEN in deployment, but a distinct env
  // var name (chat-side vs. admin-side).
  "SHIPWRIGHT_CHAT_PUSH_WEBHOOK_TOKEN",
  "GOOGLE_CLIENT_SECRET",
  // Voice provider keys, held in the runtime-only record; a leftover bundle
  // copy is still masked.
  "GROQ_API_KEY",
  "ELEVENLABS_API_KEY",
] as const;

/**
 * Secret env var names added after `SECRET_ENV_VARS` was published. Kept in a
 * separate list so the published tuple type stays unchanged; callers that mask
 * or scrub secrets use both lists.
 */
export const ADDITIONAL_SECRET_ENV_VARS: readonly string[] = [
  // Codex runtime API key (SHIPWRIGHT_AGENT_RUNTIME=codex).
  "CODEX_API_KEY",
  // Token of an Anthropic-compatible gateway (the `gateway` model sign-in).
  "ANTHROPIC_AUTH_TOKEN",
  // The chat service's own names for its seeded admin token and the key it
  // presents to the agents service.
  "CHAT_SEED_ADMIN_TOKEN",
  "SHIPWRIGHT_CHAT_AGENTS_API_KEY",
];

/** Every secret-shaped env var name: `SECRET_ENV_VARS` plus the additional list. */
export function allSecretEnvVars(): string[] {
  return [...SECRET_ENV_VARS, ...ADDITIONAL_SECRET_ENV_VARS];
}
