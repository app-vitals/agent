/**
 * lib/credential-source.ts
 *
 * The `platform:<name>` credential source. The generated routes (task-store,
 * admin, chat) carry the generated names; a stored custom route may name only
 * the runtime-held credentials (slack-bot, groq, elevenlabs), which the admin
 * resolves from the runtime credential record first and the env bundle second.
 * Each platform source names the env var that holds the token (so child-env
 * can blank it) and whether the runtime's own env may back it when the agent
 * env bundle has no value. The generated `admin` source (the tools token) is
 * also resolved record first, bundle second (`recordName`).
 */

export const PLATFORM_SOURCE_PREFIX: string = "platform:";
export const AGENT_ENV_SOURCE_PREFIX: string = "agent-env:";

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
   * record (the tools token): the record name the admin reads first, with
   * the env bundle value (tokenVar) as the fallback. A custom route still
   * may not name it.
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
 * The runtime credential record name to read first for a source: the
 * custom-route record name, else a generated source's `recordName`. Null
 * when the source is bundle-only.
 */
export function platformRecordName(
  source: PlatformCredentialSource,
): string | null {
  return source.runtimeCredential ?? source.recordName ?? null;
}

/**
 * The record name backing a generated platform source's env var
 * (`SHIPWRIGHT_AGENT_TOOLS_API_KEY` for `admin`), so an `agent-env:KEY` route
 * on that var is resolved record first too. Null for any other key.
 */
export function generatedRecordNameForTokenVar(key: string): string | null {
  for (const source of Object.values(PLATFORM_CREDENTIAL_SOURCES)) {
    if (source.recordName && source.tokenVar === key) return source.recordName;
  }
  return null;
}

/** The env var named by an `agent-env:KEY` or `platform:NAME` source, else null. */
export function credentialSourceTokenVar(source: string): string | null {
  if (source.startsWith(AGENT_ENV_SOURCE_PREFIX)) {
    return source.slice(AGENT_ENV_SOURCE_PREFIX.length);
  }
  if (source.startsWith(PLATFORM_SOURCE_PREFIX)) {
    return (
      platformCredentialSource(source.slice(PLATFORM_SOURCE_PREFIX.length))
        ?.tokenVar ?? null
    );
  }
  return null;
}
