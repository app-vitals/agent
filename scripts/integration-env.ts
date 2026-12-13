/**
 * Pure helpers for `bun run test:integration:env` (scripts/test-integration-env.ts).
 */

const MAX_IDENT = 63;

/** Database name (path segment, decoded) of a connection URL. */
export function databaseNameOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
}

/** Quote a Postgres identifier. */
export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function sanitize(base: string): string {
  let s = base.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  if (!/^[a-z_]/.test(s)) s = `db_${s}`;
  return s;
}

/**
 * Names for the admin and chat databases of one run: `<base>_<kind>_<suffix>`.
 * The base is truncated (never the suffix) to fit Postgres' 63-char limit.
 */
export function deriveDatabaseNames(
  base: string,
  suffix: string,
): { admin: string; chat: string } {
  const tail = sanitize(suffix).replace(/^db_/, "");
  const make = (kind: string) => {
    const ending = `_${kind}_${tail}`;
    const head = sanitize(base).slice(
      0,
      Math.max(1, MAX_IDENT - ending.length),
    );
    return `${head}${ending}`;
  };
  return { admin: make("admin"), chat: make("chat") };
}

/** Same server, credentials and query as `url`, different database. */
export function urlForDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(database)}`;
  return u.toString();
}

/** Strip connection strings (and their passwords) from text before logging. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (!s) continue;
    out = out.replaceAll(s, "[redacted-url]");
    try {
      const u = new URL(s);
      for (const p of [u.password, decodeURIComponent(u.password)]) {
        if (p) out = out.replaceAll(p, "[redacted]");
      }
    } catch {
      // not a URL; the literal replacement above is all we can do
    }
  }
  return out.replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted-url]");
}
