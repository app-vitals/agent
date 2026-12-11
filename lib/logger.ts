/**
 * lib/logger.ts
 * Shared structured (JSON) logger built on pino. Services create one root
 * logger and derive child loggers per component, so every line is a JSON
 * object with level, time and component fields that log pipelines can query.
 *
 * Secrets: values of SECRET_ENV_VARS are never logged by design; callers pass
 * structured fields, not raw env. `redact` additionally censors common
 * credential-bearing field paths.
 */

import pino, { type DestinationStream, type Logger } from "pino";

export type { Logger };

export interface CreateLoggerOptions {
  /** Component name added to every line as `component`. */
  component?: string;
  /** Minimum level; defaults to LOG_LEVEL, then "info". */
  level?: string;
  /** Output stream; defaults to stdout. Mainly for tests. */
  destination?: DestinationStream;
}

const REDACT_PATHS: string[] = [
  "token",
  "password",
  "secret",
  "authorization",
  "*.token",
  "*.password",
  "*.secret",
  "*.authorization",
  "headers.authorization",
  "headers.cookie",
];

export function createLogger(opts: CreateLoggerOptions = {}): Logger {
  const level = opts.level ?? process.env.LOG_LEVEL ?? "info";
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
