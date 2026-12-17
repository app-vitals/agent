/**
 * lib/logger.ts
 * Shared structured (JSON) logger built on pino. Services create one root
 * logger and derive child loggers per component, so every line is a JSON
 * object with level, time and component fields that log pipelines can query.
 *
 * Secrets: callers should pass structured fields, never raw env or secret
 * values. `redact` is a best-effort backstop that censors a fixed list of
 * common credential-bearing field paths (top level, one level deep and a few
 * known nested paths); fields outside that list are logged as-is.
 */

import pino, { type DestinationStream, type Logger } from "pino";

export type { Logger };

export interface CreateLoggerOptions {
  /** Component name added to every line as `component`. */
  component?: string;
  /** Minimum level; defaults to LOG_LEVEL, then "info". Unknown values fall back to "info". */
  level?: string;
  /** Output stream; defaults to stdout. Mainly for tests. */
  destination?: DestinationStream;
}

const SECRET_KEYS: readonly string[] = [
  "token",
  "password",
  "secret",
  "authorization",
  "apiKey",
  "access_token",
  "cookie",
  '["set-cookie"]',
];

// `*` matches exactly one level, so deeper well-known paths are listed explicitly.
const REDACT_PATHS: string[] = [
  ...SECRET_KEYS,
  ...SECRET_KEYS.map((k) => (k.startsWith("[") ? `*${k}` : `*.${k}`)),
  "headers.authorization",
  "headers.cookie",
  'headers["set-cookie"]',
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["set-cookie"]',
  "res.headers.authorization",
  "res.headers.cookie",
  'res.headers["set-cookie"]',
  "config.auth.token",
  "config.auth.password",
];

const VALID_LEVELS: ReadonlySet<string> = new Set([
  ...Object.keys(pino.levels.values),
  "silent",
]);

/** Returns `level` if pino knows it, else "info" (pino throws on unknown levels). */
function resolveLevel(level: string | undefined): string {
  return level && VALID_LEVELS.has(level) ? level : "info";
}

export function createLogger(opts: CreateLoggerOptions = {}): Logger {
  const level = resolveLevel(opts.level ?? process.env.LOG_LEVEL);
  const base = opts.component ? { component: opts.component } : {};
  const options = {
    level,
    base,
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label: string) => ({ level: label }) },
  };
  return opts.destination ? pino(options, opts.destination) : pino(options);
}
