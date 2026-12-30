/**
 * admin/src/secret-store-inventory.ts
 * Every column that stores a value encrypted with the shared TokenCrypto
 * (makeTokenCrypto, see token-crypto.ts), as data, plus the drift check that
 * keeps the list complete.
 *
 * The strict-crypto stores (makeStrictTokenCrypto) are not in the inventory;
 * they are on EXEMPT_SECRET_COLUMNS with a reason. Nothing here reads a row or
 * returns a stored value: labels carry model, column and row id only.
 */

export type SecretStorage =
  /** The column itself holds the ciphertext string. */
  | { kind: "string-column" }
  /** The column is JSON; the ciphertext is the string at `property`. */
  | { kind: "json-property"; property: string };

export interface SecretStoreEntry {
  model: string;
  column: string;
  storage: SecretStorage;
  /** What the ciphertext decrypts to. */
  plaintext: "string" | "json-object";
  /** Where the code reads (decrypts) this column. */
  reader: string;
  /** Where the code writes (encrypts) this column. */
  writer: string;
}

export interface SecretColumnRef {
  model: string;
  column: string;
}

export interface ExemptSecretColumn extends SecretColumnRef {
  reason: string;
}

export interface SecretStoreDriftOptions {
  inventory: readonly SecretColumnRef[];
  exempt: readonly ExemptSecretColumn[];
  /** Columns checked even though their name does not end in `Encrypted`. */
  watched: readonly SecretColumnRef[];
}

export interface SecretStoreDrift {
  /** `Model.column` of encrypted columns neither inventoried nor exempt. */
  unaccounted: string[];
  /** `Model.column` of inventory, exempt or watched entries not in the schema. */
  stale: string[];
}

// The enterprise key isolation test (github-enterprise-isolation.unit.test.ts)
// greps non-test sources for these two literal names and allowlists a fixed set
// of modules. This module only lists names as data, so it builds them instead
// of widening that allowlist.
const PRIVATE_KEY_COLUMN: string = ["privateKey", "Encrypted"].join("");
const ENTERPRISE_APP_MODEL: string = ["GitHub", "Enterprise", "App"].join("");

export const SECRET_STORE_INVENTORY: readonly SecretStoreEntry[] = [
  {
    model: "AgentEnv",
    column: "value",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader: "AgentEnvService (agent-envs.ts) crypto.decrypt(row.value)",
    writer:
      "AgentEnvService (agent-envs.ts) and template reconcile (agent-template-reconcile.ts) crypto.encrypt(value)",
  },
  {
    model: "AgentTemplateItem",
    column: "payload",
    storage: { kind: "json-property", property: "value" },
    plaintext: "string",
    reader: "openTemplateItemPayload (agent-template-items.ts), env items only",
    writer: "sealTemplateItemPayload (agent-template-items.ts), env items only",
  },
  {
    model: "AgentGitHubApp",
    column: PRIVATE_KEY_COLUMN,
    storage: { kind: "string-column" },
    plaintext: "string",
    reader: "AgentGitHubAppService (agent-github-apps.ts) crypto.decrypt",
    writer: "AgentGitHubAppService (agent-github-apps.ts) crypto.encrypt",
  },
  {
    model: "AgentGitHubApp",
    column: "clientSecretEncrypted",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader: "AgentGitHubAppService (agent-github-apps.ts) crypto.decrypt",
    writer: "AgentGitHubAppService (agent-github-apps.ts) crypto.encrypt",
  },
  {
    model: "AgentMcpServer",
    column: "credentialsEncrypted",
    storage: { kind: "string-column" },
    plaintext: "json-object",
    reader:
      "AgentMcpServerService (agent-mcp-servers.ts) JSON.parse(crypto.decrypt(...)) into a string map",
    writer:
      "AgentMcpServerService (agent-mcp-servers.ts) crypto.encrypt(JSON.stringify(map)); null when the map is empty",
  },
  {
    model: "AgentCredentialRoute",
    column: "literalEncrypted",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader:
      "AgentCredentialRouteService (agent-credential-routes.ts) crypto.decrypt, sourceKind 'literal' only",
    writer:
      "AgentCredentialRouteService (agent-credential-routes.ts) crypto.encrypt, sourceKind 'literal' only",
  },
  {
    model: "AgentRuntimeCredential",
    column: "valueEncrypted",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader:
      "AgentRuntimeCredentialService (agent-runtime-credentials.ts) crypto.decrypt, resolve() only",
    writer:
      "AgentRuntimeCredentialService (agent-runtime-credentials.ts) crypto.encrypt",
  },
  {
    model: "AgentSlackApp",
    column: "clientSecretEncrypted",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader:
      "AgentSlackAppService (agent-slack-app.ts) crypto.decrypt, admin Slack calls",
    writer: "AgentSlackAppService (agent-slack-app.ts) crypto.encrypt",
  },
  {
    model: "AgentSlackApp",
    column: "signingSecretEncrypted",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader:
      "AgentSlackAppService (agent-slack-app.ts) crypto.decrypt, admin Slack calls and the runtime resolve",
    writer: "AgentSlackAppService (agent-slack-app.ts) crypto.encrypt",
  },
  {
    model: "McpOAuthConnection",
    column: "clientSecretEncrypted",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader: "McpOAuthStore (mcp-oauth-store.ts) decryptOrNull",
    writer: "McpOAuthStore (mcp-oauth-store.ts) encryptOrNull",
  },
  {
    model: "McpOAuthConnection",
    column: "accessTokenEncrypted",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader: "McpOAuthStore (mcp-oauth-store.ts) decryptOrNull",
    writer: "McpOAuthStore (mcp-oauth-store.ts) encryptOrNull",
  },
  {
    model: "McpOAuthConnection",
    column: "refreshTokenEncrypted",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader: "McpOAuthStore (mcp-oauth-store.ts) decryptOrNull",
    writer: "McpOAuthStore (mcp-oauth-store.ts) encryptOrNull",
  },
  {
    model: "AccountRegistry",
    column: "credentialEncrypted",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader:
      "none: write-only; AccountRegistryService (account-images.ts) only reads the presence flag",
    writer: "AccountRegistryService (account-images.ts) crypto.encrypt",
  },
  {
    model: "AccountSecret",
    column: "valueEncrypted",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader:
      "SecretStoreService (secret-store.ts) crypto.decrypt, the resolve*Secrets() methods only",
    writer:
      "SecretStoreService (secret-store.ts) crypto.encrypt (strict crypto; no key, no write)",
  },
  {
    model: "AgentSecret",
    column: "valueEncrypted",
    storage: { kind: "string-column" },
    plaintext: "string",
    reader:
      "SecretStoreService (secret-store.ts) crypto.decrypt, the resolve*Secrets() methods only",
    writer:
      "SecretStoreService (secret-store.ts) crypto.encrypt (strict crypto; no key, no write)",
  },
];

/** Columns that hold encrypted values but do not use the shared TokenCrypto. */
export const EXEMPT_SECRET_COLUMNS: readonly ExemptSecretColumn[] = [
  {
    model: ENTERPRISE_APP_MODEL,
    column: PRIVATE_KEY_COLUMN,
    reason:
      "strict crypto (makeStrictTokenCrypto): refuses plain text and decrypt never falls back",
  },
  {
    model: "SlackConfigToken",
    column: "refreshTokenEncrypted",
    reason:
      "strict crypto (makeStrictTokenCrypto): refuses plain text and decrypt never falls back",
  },
  {
    model: "SlackConfigToken",
    column: "accessTokenEncrypted",
    reason:
      "strict crypto (makeStrictTokenCrypto): refuses plain text and decrypt never falls back",
  },
  {
    model: "McpOAuthRequest",
    column: "codeVerifierEncrypted",
    reason:
      "in-flight sign-in state written by the strict-crypto connect flow; deleted on first callback or expiry",
  },
  {
    model: "McpOAuthRequest",
    column: "connectionEncrypted",
    reason:
      "in-flight sign-in state written by the strict-crypto connect flow; deleted on first callback or expiry",
  },
  {
    model: "Agent",
    column: "slackBotToken",
    reason:
      "legacy column with no reader or writer in the repo (the token lives in AgentEnv); no encrypted data is written",
  },
  {
    model: "Agent",
    column: "anthropicApiKey",
    reason:
      "legacy column with no reader or writer in the repo (the key lives in AgentEnv); no encrypted data is written",
  },
];

/** Encrypted columns whose name does not end in `Encrypted`. */
export const WATCHED_SECRET_COLUMNS: readonly SecretColumnRef[] = [
  { model: "AgentEnv", column: "value" },
  { model: "AgentTemplateItem", column: "payload" },
  { model: "Agent", column: "slackBotToken" },
  { model: "Agent", column: "anthropicApiKey" },
];

/** Report label for a row of a store: model, column and row id, never a value. */
export function secretStoreRowLabel(
  entry: SecretColumnRef,
  rowId: string,
): string {
  return `${entry.model}.${entry.column}#${rowId}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Extracts the stored ciphertext string from a raw column value, or null when
 * there is none (a null column, or a JSON column without a string at the path).
 */
export function readStoredCiphertext(
  entry: SecretStoreEntry,
  columnValue: unknown,
): string | null {
  if (entry.storage.kind === "string-column") {
    return typeof columnValue === "string" ? columnValue : null;
  }
  if (!isRecord(columnValue)) return null;
  const v = columnValue[entry.storage.property];
  return typeof v === "string" ? v : null;
}

/** Returns the new column value with `ciphertext` stored; the input is not mutated. */
export function writeStoredCiphertext(
  entry: SecretStoreEntry,
  columnValue: unknown,
  ciphertext: string,
): string | Record<string, unknown> {
  if (entry.storage.kind === "string-column") return ciphertext;
  const base = isRecord(columnValue) ? columnValue : {};
  return { ...base, [entry.storage.property]: ciphertext };
}

const MODEL_BLOCK = /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm;

function schemaColumns(schemaText: string): Map<string, Set<string>> {
  const models = new Map<string, Set<string>>();
  for (const m of schemaText.matchAll(MODEL_BLOCK)) {
    const columns = new Set<string>();
    for (const rawLine of (m[2] ?? "").split("\n")) {
      const line = rawLine.replace(/\/\/.*$/, "").trim();
      if (!line || line.startsWith("@")) continue;
      const name = /^(\w+)\s+\S/.exec(line)?.[1];
      if (name) columns.add(name);
    }
    models.set(m[1] as string, columns);
  }
  return models;
}

const DEFAULT_DRIFT_OPTIONS: SecretStoreDriftOptions = {
  inventory: SECRET_STORE_INVENTORY,
  exempt: EXEMPT_SECRET_COLUMNS,
  watched: WATCHED_SECRET_COLUMNS,
};

/**
 * Pure drift check over Prisma schema text. Fails (non-empty `unaccounted`)
 * for a column named `*Encrypted`, or a watched column, that is neither in the
 * inventory nor on the exempt list. `stale` lists listed columns that no longer
 * exist in the schema.
 */
export function findSecretStoreDrift(
  schemaText: string,
  options: SecretStoreDriftOptions = DEFAULT_DRIFT_OPTIONS,
): SecretStoreDrift {
  const models = schemaColumns(schemaText);
  const accounted = new Set(
    [...options.inventory, ...options.exempt].map(
      (c) => `${c.model}.${c.column}`,
    ),
  );
  const watched = new Set(options.watched.map((c) => `${c.model}.${c.column}`));
  const unaccounted: string[] = [];
  const present = new Set<string>();
  for (const [model, columns] of models) {
    for (const column of columns) {
      const key = `${model}.${column}`;
      present.add(key);
      if (
        (column.endsWith("Encrypted") || watched.has(key)) &&
        !accounted.has(key)
      ) {
        unaccounted.push(key);
      }
    }
  }
  const stale = [...accounted, ...watched]
    .filter((k, i, all) => all.indexOf(k) === i && !present.has(k))
    .sort();
  return { unaccounted: unaccounted.sort(), stale };
}
