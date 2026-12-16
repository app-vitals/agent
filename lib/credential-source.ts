/**
 * lib/credential-source.ts
 *
 * The `platform:<name>` credential source. It is carried only by the routes
 * the platform generates (task-store, admin, chat); stored custom routes keep
 * using `agent-env:KEY`. Each platform source names the env var that holds the
 * token (so child-env can blank it) and whether the runtime's own env may back
 * it when the agent env bundle has no value.
 */

export const PLATFORM_SOURCE_PREFIX: string = "platform:";
export const AGENT_ENV_SOURCE_PREFIX: string = "agent-env:";

export interface PlatformCredentialSource {
  /** Env var holding the token. */
  tokenVar: string;
  /** True when the runtime's pod env may supply the value. */
  runtimeFallback: boolean;
}

export const PLATFORM_CREDENTIAL_SOURCES: Readonly<
  Record<string, PlatformCredentialSource>
> = {
  "task-store": {
    tokenVar: "SHIPWRIGHT_TASK_STORE_TOKEN",
    runtimeFallback: true,
  },
  admin: { tokenVar: "SHIPWRIGHT_AGENT_TOOLS_API_KEY", runtimeFallback: false },
  chat: { tokenVar: "SHIPWRIGHT_CHAT_SERVICE_TOKEN", runtimeFallback: true },
};

/** The platform source for `name`, or null when unknown. */
export function platformCredentialSource(
  name: string,
): PlatformCredentialSource | null {
  return Object.hasOwn(PLATFORM_CREDENTIAL_SOURCES, name)
    ? PLATFORM_CREDENTIAL_SOURCES[name]
    : null;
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
