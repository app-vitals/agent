/**
 * runtime/runtime-credentials.ts
 *
 * The agent's runtime-only credentials (the Slack bot and app tokens first),
 * fetched from the admin API's `GET /agents/{id}/runtime-credentials/resolved`
 * with the runtime-kind key (admin/src/agent-runtime-credentials.ts), the same
 * way the MCP proxy fetches `mcp-servers/resolved`.
 *
 * The record is the only source: withRuntimeCredentials drops any bundle
 * value under a record-only name (RECORD_ONLY_CREDENTIAL_NAMES) and lays the
 * record values over what is left. syncConfig() applies the result to
 * process.env, so every reader of SLACK_BOT_TOKEN/SLACK_APP_TOKEN (Slack
 * startup, the Slack MCP backend), the voice keys and the task-store admin
 * token sees the record value or nothing. The same holds for the tools token
 * (SHIPWRIGHT_AGENT_TOOLS_API_KEY), which lib/child-env.ts maps to the
 * model's SHIPWRIGHT_AGENT_API_KEY.
 *
 * The agent's GitHub PAT (GH_TOKEN) is the exception: the record value comes
 * first, the bundle copy is the fallback while agents migrate, and a record
 * value never reaches process.env this way. withRuntimeCredentials leaves it
 * (and the bundle copy it replaces) out of the env, and github-pat.ts holds it
 * for its readers.
 *
 * Log lines carry a status code at most, never a value.
 */

import {
  RECORD_ONLY_CREDENTIAL_NAMES,
  withoutRecordOnlyCredentials,
} from "@app-vitals/agent-lib/credential-source";
import { GITHUB_PAT_NAME } from "./github-pat.ts";

export type RuntimeCredentialValues = Record<string, string>;

/**
 * Record names whose value is held outside process.env (github-pat.ts). When
 * the record has a value, neither it nor the bundle copy goes into the env;
 * without one, the bundle copy is kept as the fallback.
 */
const RECORD_CREDENTIALS_HELD_OUTSIDE_ENV: readonly string[] = [
  GITHUB_PAT_NAME,
];

/**
 * The env a reader should use: the bundle env minus the record-only names,
 * with every non-empty record value laid over it. A bundle value under a
 * record-only name is ignored. A name held outside the env
 * (RECORD_CREDENTIALS_HELD_OUTSIDE_ENV) is left out when the record has a
 * value for it. Pure.
 */
export function withRuntimeCredentials(
  bundleEnv: Readonly<Record<string, string>>,
  record: Readonly<RuntimeCredentialValues>,
): Record<string, string> {
  const out = withoutRecordOnlyCredentials(bundleEnv);
  for (const [name, value] of Object.entries(record)) {
    if (typeof value !== "string" || value === "") continue;
    if (RECORD_CREDENTIALS_HELD_OUTSIDE_ENV.includes(name)) delete out[name];
    else out[name] = value;
  }
  return out;
}

/**
 * The record-only names whose bundle copy is dropped with no record value to
 * replace it: an agent whose record has no value set for them. Pure.
 */
export function ignoredBundleCredentialNames(
  bundleEnv: Readonly<Record<string, string>>,
  record: Readonly<RuntimeCredentialValues>,
): string[] {
  return RECORD_ONLY_CREDENTIAL_NAMES.filter(
    (name) => !!bundleEnv[name] && !record[name],
  );
}

/** Warns about ignored bundle copies (see ignoredBundleCredentialNames). */
export type IgnoredBundleCredentialWarner = (
  bundleEnv: Readonly<Record<string, string>>,
  record: Readonly<RuntimeCredentialValues>,
) => void;

/**
 * A warner that logs each ignored name once for its lifetime (create one per
 * process). The line carries names only, never a value, and says the value
 * must be set in the runtime credential record.
 */
export function createIgnoredBundleCredentialWarner(
  log: (message: string) => void = (m) => console.warn(m),
): IgnoredBundleCredentialWarner {
  const warned = new Set<string>();
  return (bundleEnv, record) => {
    const names = ignoredBundleCredentialNames(bundleEnv, record).filter(
      (n) => !warned.has(n),
    );
    if (names.length === 0) return;
    for (const n of names) warned.add(n);
    log(
      `[runtime-credentials] ignoring env bundle value(s) with no runtime credential record value: ${names.join(", ")}. ` +
        "The runtime reads these from the record only; the bundle copy is ignored, so set the value in the runtime credential record (docs/encryption-at-rest.md#runtime-only-credential-record).",
    );
  };
}

function isStringRecord(v: unknown): v is RuntimeCredentialValues {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    Object.values(v).every((x) => typeof x === "string")
  );
}

export interface RuntimeCredentialSourceOptions {
  apiUrl: string;
  agentId: string;
  /** The runtime-kind key. Held in memory only. */
  apiKey: string;
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

/**
 * Fetches the record and remembers the last good answer, so a failed fetch
 * keeps the current values.
 */
export class RuntimeCredentialSource {
  private readonly url: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly log: (message: string) => void;
  private current: RuntimeCredentialValues = {};

  constructor(options: RuntimeCredentialSourceOptions) {
    this.url = `${options.apiUrl.replace(/\/+$/, "")}/agents/${encodeURIComponent(options.agentId)}/runtime-credentials/resolved`;
    this.apiKey = options.apiKey;
    this.fetchFn = options.fetch ?? fetch;
    this.log = options.log ?? ((m) => console.warn(m));
  }

  /** The last good values (empty before the first successful fetch). */
  values(): RuntimeCredentialValues {
    return { ...this.current };
  }

  /**
   * Fetches the record and returns the values to use. Only a 200 replaces
   * them. A 404 or 503 (an admin without the record, or a proxy error) and
   * any other failure keep the last good values, so the config sync never
   * removes a record value it has applied on such a tick (`{}` before the
   * first good fetch). Never throws.
   */
  async refresh(): Promise<RuntimeCredentialValues> {
    const next = await this.fetchValues();
    if (next !== null) this.current = next;
    return this.values();
  }

  private async fetchValues(): Promise<RuntimeCredentialValues | null> {
    if (!this.apiKey) return null;
    let response: Response;
    try {
      response = await this.fetchFn(this.url, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
        },
      });
    } catch {
      // The error text may echo request details; log nothing more.
      this.log("[runtime-credentials] fetch failed; keeping current values");
      return null;
    }
    if (response.status === 404 || response.status === 503) {
      // Expected from an admin without the record: no log line.
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      this.log(
        `[runtime-credentials] fetch returned ${response.status}; keeping current values`,
      );
      return null;
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      this.log(
        "[runtime-credentials] response is not JSON; keeping current values",
      );
      return null;
    }
    const credentials = (body as { credentials?: unknown } | null)?.credentials;
    if (!isStringRecord(credentials)) {
      this.log(
        "[runtime-credentials] response is malformed; keeping current values",
      );
      return null;
    }
    return { ...credentials };
  }
}
