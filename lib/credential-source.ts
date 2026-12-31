/**
 * lib/credential-source.ts
 *
 * The `platform:<name>` credential source. The generated routes (task-store,
 * admin, chat) carry the generated names; a stored custom route may name only
 * the runtime-held credentials (slack-bot, groq, elevenlabs), which the admin
 * resolves from the runtime credential record only. Each platform source names
 * the env var that holds the token (so child-env can blank it) and whether the
 * runtime's own env may back it when the agent env bundle has no value. The
 * generated `admin` source (the tools token) is also resolved from the record
 * only (`recordName`).
 */

/**
 * Credentials the platform reads from the runtime credential record, never from
 * the env bundle: the runtime and admin ignore a bundle value under any of
 * these names. Admin's `RUNTIME_CREDENTIAL_NAMES` lists the same names.
 *
 * A leftover bundle copy does not reach a child env either. The GitHub PAT
 * (GH_TOKEN) is not on the child-env.ts denylist, though: a GH_TOKEN the
 * deployment sets itself, and the record PAT of an agent with no brokered gh or
 * git route, must still reach children.
 */
export const RECORD_ONLY_CREDENTIAL_NAMES: readonly string[] = [
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "GROQ_API_KEY",
  "ELEVENLABS_API_KEY",
  "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
  "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
  "GH_TOKEN",
];

/** `env` without any record-only credential name (a leftover bundle copy). */
export function withoutRecordOnlyCredentials(
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = { ...env };
  for (const name of RECORD_ONLY_CREDENTIAL_NAMES) delete out[name];
  return out;
}

export const PLATFORM_SOURCE_PREFIX: string = "platform:";

/** Prefix of a source that names one of the agent's secrets (`secret:NAME`). */
export const SECRET_SOURCE_PREFIX: string = "secret:";

/**
 * Prefix of a source that names a Google service account
 * (`google-service-account:EMAIL`, `http` routes only). The admin mints
 * short-lived read-only tokens for it and resolves the route as a `literal`,
 * like a secret; the runtime sees this source only in the masked list.
 */
export const GOOGLE_SERVICE_ACCOUNT_SOURCE_PREFIX: string =
  "google-service-account:";

/** The account named by a `google-service-account:EMAIL` source, else null. */
export function googleServiceAccountOf(source: string): string | null {
  return source.startsWith(GOOGLE_SERVICE_ACCOUNT_SOURCE_PREFIX)
    ? source.slice(GOOGLE_SERVICE_ACCOUNT_SOURCE_PREFIX.length)
    : null;
}

/**
 * Whether the broker serves a route of `kind` with this credential source. Any
 * source not listed here is not served, whatever its name: `literal`,
 * `secret:NAME` and `platform:NAME`, plus `github-app` for `git` and `gh`, and
 * `google-service-account:EMAIL` for `http`.
 */
export function isServedCredentialSource(
  kind: string,
  source: string,
): boolean {
  if (source === "github-app") return kind === "git" || kind === "gh";
  if (googleServiceAccountOf(source) !== null) return kind === "http";
  return (
    source === "literal" ||
    source.startsWith(SECRET_SOURCE_PREFIX) ||
    source.startsWith(PLATFORM_SOURCE_PREFIX)
  );
}

export interface PlatformCredentialSource {
  /** Env var holding the token. */
  tokenVar: string;
  /** True when the runtime's pod env may supply the value. */
  runtimeFallback: boolean;
  /**
   * Set only for the names a custom route may use: the runtime credential
   * record name (the same as tokenVar).
   */
  runtimeCredential?: string;
  /**
   * Set on a generated source whose token lives in the runtime credential
   * record (the tools token): the record name the admin reads, and only it.
   * A custom route still may not name it.
   */
  recordName?: string;
}

export const PLATFORM_CREDENTIAL_SOURCES: Readonly<
  Record<string, PlatformCredentialSource>
> = {
  "task-store": {
    tokenVar: "SHIPWRIGHT_TASK_STORE_TOKEN",
    runtimeFallback: true,
  },
  admin: {
    tokenVar: "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
    runtimeFallback: false,
    recordName: "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
  },
  chat: { tokenVar: "SHIPWRIGHT_CHAT_SERVICE_TOKEN", runtimeFallback: true },
  "slack-bot": {
    tokenVar: "SLACK_BOT_TOKEN",
    runtimeFallback: false,
    runtimeCredential: "SLACK_BOT_TOKEN",
  },
  groq: {
    tokenVar: "GROQ_API_KEY",
    runtimeFallback: false,
    runtimeCredential: "GROQ_API_KEY",
  },
  elevenlabs: {
    tokenVar: "ELEVENLABS_API_KEY",
    runtimeFallback: false,
    runtimeCredential: "ELEVENLABS_API_KEY",
  },
};

/** The platform names a custom route may use (runtime-held credentials). */
export const CUSTOM_PLATFORM_SOURCE_NAMES: readonly string[] = Object.entries(
  PLATFORM_CREDENTIAL_SOURCES,
)
  .filter(([, p]) => p.runtimeCredential !== undefined)
  .map(([name]) => name);

/**
 * The custom-route platform name for an env key (`SLACK_BOT_TOKEN` ->
 * `slack-bot`), or null when the key is not an allowlisted runtime credential.
 */
export function customPlatformNameForKey(key: string): string | null {
  return (
    CUSTOM_PLATFORM_SOURCE_NAMES.find(
      (n) => PLATFORM_CREDENTIAL_SOURCES[n].runtimeCredential === key,
    ) ?? null
  );
}

/** The platform source for `name`, or null when unknown. */
export function platformCredentialSource(
  name: string,
): PlatformCredentialSource | null {
  return Object.hasOwn(PLATFORM_CREDENTIAL_SOURCES, name)
    ? PLATFORM_CREDENTIAL_SOURCES[name]
    : null;
}

/**
 * The runtime credential record name to read for a source: the custom-route
 * record name, else a generated source's `recordName`. Null when the source
 * reads the env bundle (task-store, chat).
 */
export function platformRecordName(
  source: PlatformCredentialSource,
): string | null {
  return source.runtimeCredential ?? source.recordName ?? null;
}

/** The env var named by a `platform:NAME` source, else null. */
export function credentialSourceTokenVar(source: string): string | null {
  if (source.startsWith(PLATFORM_SOURCE_PREFIX)) {
    return (
      platformCredentialSource(source.slice(PLATFORM_SOURCE_PREFIX.length))
        ?.tokenVar ?? null
    );
  }
  return null;
}

/**
 * The error message of the admin API's 503 on the credential-route routes when
 * it serves none. The runtime tells that answer apart from a 503 sent by
 * something in front of an unavailable admin.
 */
export const CREDENTIAL_ROUTES_NOT_CONFIGURED_MESSAGE: string =
  "Credential routes are not configured";

/** The public registry of an `npm` credential route that names none. */
export const NPM_PUBLIC_REGISTRY_URL: string = "https://registry.npmjs.org";
