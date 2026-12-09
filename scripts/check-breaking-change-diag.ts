/**
 * scripts/check-breaking-change-diag.ts
 *
 * Observability for the breaking-change gate: bounded child-process capture,
 * a per-call timeout, per-phase elapsed time, and the failure detail printed
 * when a classifier fails closed.
 *
 * Public repo: nothing here prints a repo name (counts only), a URL, or the
 * value of a secret-looking env var. Captured output is bounded in size.
 */

/** Env var that overrides the per-child timeout, in milliseconds. */
export const CHILD_TIMEOUT_ENV: string = "BREAKING_CHANGE_CHILD_TIMEOUT_MS";

/** Generous: the slowest healthy child (npx fetch plus break-check on the admin package) stays well under it. */
export const DEFAULT_CHILD_TIMEOUT_MS: number = 15 * 60 * 1000;

/** Most bytes of child output kept per child. */
export const MAX_CAPTURE_BYTES: number = 16 * 1024;
/** Most lines of child output printed on a failure. */
export const MAX_TAIL_LINES: number = 30;
/** Most characters of an error message printed. */
export const MAX_MESSAGE_CHARS: number = 500;

export function childTimeoutMs(
  env: Record<string, string | undefined>,
): number {
  const n = Number(env[CHILD_TIMEOUT_ENV]);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_CHILD_TIMEOUT_MS;
}

/** What a finished child looked like. */
export interface ChildOutcome {
  status: number | null;
  /** Terminating signal, when the child was killed. */
  signal?: string | null;
  /** True when the timeout killed it. */
  timedOut?: boolean;
  /** True when the child could not be spawned or errored. */
  error?: boolean;
  errorMessage?: string;
  /** Bounded tail of combined stdout and stderr. */
  output?: string;
}

/** The last `maxBytes` characters of `text`. */
export function boundedTail(text: string, maxBytes = MAX_CAPTURE_BYTES) {
  return text.length > maxBytes ? text.slice(text.length - maxBytes) : text;
}

interface SpawnLike {
  status: number | null;
  signal?: string | null;
  error?: (Error & { code?: string }) | undefined;
  stdout?: unknown;
  stderr?: unknown;
}

const asText = (v: unknown): string =>
  v === null || v === undefined ? "" : String(v);

/** Normalises a spawnSync result into a ChildOutcome (status is null when a signal ended it). */
export function describeSpawn(r: SpawnLike): ChildOutcome {
  const timedOut = r.error?.code === "ETIMEDOUT";
  const out: ChildOutcome = {
    status: r.signal ? null : r.status,
    error: !!r.error,
    output: boundedTail(`${asText(r.stdout)}${asText(r.stderr)}`),
  };
  if (r.signal) out.signal = r.signal;
  if (timedOut) out.timedOut = true;
  if (r.error) out.errorMessage = r.error.message;
  return out;
}

/** One-line "exit status N" / "signal S" / "timed out" summary of a child. */
export function summarizeOutcome(o: ChildOutcome): string {
  if (o.timedOut) return "timed out";
  if (o.signal) return `signal ${o.signal}`;
  if (o.status !== null) return `exit status ${o.status}`;
  return o.errorMessage ?? "no exit status";
}

const SECRET_KEY = /ANTHROPIC|TOKEN|SECRET|KEY|PASSWORD|AUTH|CREDENTIAL/i;
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

export interface FailureInfo {
  phase: string;
  status?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  message?: string;
  output?: string;
}

export interface DiagnosticsOptions {
  now?: () => number;
  /** Env whose secret-looking values are redacted from anything printed. */
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

const fmt = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export class Diagnostics {
  readonly phases = new Map<string, number>();
  failure?: FailureInfo;
  /** The phase that was running (set on entry, cleared when it returns normally). */
  current?: string;
  private readonly now: () => number;
  private readonly start: number;
  private readonly secrets: string[];
  private readonly timeoutMs: number;

  constructor(opts: DiagnosticsOptions = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.start = this.now();
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CHILD_TIMEOUT_MS;
    this.secrets = Object.entries(opts.env ?? {})
      .filter(([k, v]) => SECRET_KEY.test(k) && v && v.length >= 4)
      .map(([, v]) => v as string)
      .sort((a, b) => b.length - a.length);
  }

  private add(phase: string, ms: number) {
    this.phases.set(phase, (this.phases.get(phase) ?? 0) + ms);
  }

  /** Runs `fn`, adding its elapsed time to `phase` (also when it throws). */
  time<T>(phase: string, fn: () => T): T {
    const t = this.now();
    this.current = phase;
    try {
      const r = fn();
      this.current = undefined;
      return r;
    } finally {
      this.add(phase, this.now() - t);
    }
  }

  async timeAsync<T>(phase: string, fn: () => Promise<T>): Promise<T> {
    const t = this.now();
    this.current = phase;
    try {
      const r = await fn();
      this.current = undefined;
      return r;
    } finally {
      this.add(phase, this.now() - t);
    }
  }

  /** Records why `phase` failed; the first failure wins. */
  fail(phase: string, outcome?: ChildOutcome, message?: string) {
    if (this.failure) {
      if (message && !this.failure.message) this.failure.message = message;
      return;
    }
    this.failure = {
      phase,
      status: outcome?.status,
      signal: outcome?.signal,
      timedOut: outcome?.timedOut,
      message:
        [message, outcome?.errorMessage].filter(Boolean).join(": ") ||
        undefined,
      output: outcome?.output,
    };
  }

  /** Records a caught error against the phase that was running. */
  failWith(err: unknown, fallbackPhase = "classify") {
    this.fail(
      this.current ?? fallbackPhase,
      undefined,
      err instanceof Error ? err.message : String(err),
    );
  }

  /** Removes URLs and secret-looking env values from text, and bounds it. */
  sanitize(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join("<redacted>");
    out = out.replace(URL_RE, "<url>");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal control bytes
    return out.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  }

  /** Lines describing the recorded failure, empty when none. */
  failureLines(): string[] {
    const f = this.failure;
    if (!f) return [];
    const p = "breaking-change gate:";
    const lines = [`${p} failing phase: ${f.phase}`];
    if (f.timedOut) {
      lines.push(
        `${p} timed out: yes (limit ${fmt(this.timeoutMs)}; raise ${CHILD_TIMEOUT_ENV} to allow longer)`,
      );
    } else if (f.signal) {
      lines.push(`${p} signal: ${f.signal}; timed out: no`);
    } else if (f.status !== undefined && f.status !== null) {
      lines.push(`${p} exit status: ${f.status}; timed out: no`);
    }
    if (f.message) {
      lines.push(
        `${p} error: ${boundedTail(this.sanitize(f.message), MAX_MESSAGE_CHARS)}`,
      );
    }
    const tail = this.sanitize(f.output ?? "")
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0)
      .slice(-MAX_TAIL_LINES);
    if (tail.length > 0) {
      lines.push(`${p} last output lines (${tail.length}):`);
      for (const l of tail) lines.push(`  ${boundedTail(l, 400)}`);
    }
    return lines;
  }

  /** One line per phase plus the total; empty when nothing was timed. */
  timingLines(): string[] {
    if (this.phases.size === 0) return [];
    const lines = [...this.phases].map(
      ([k, ms]) => `breaking-change gate: phase ${k}: ${fmt(ms)}`,
    );
    lines.push(`breaking-change gate: total: ${fmt(this.now() - this.start)}`);
    return lines;
  }
}

/** Most characters of one break description printed. */
export const MAX_DESCRIPTION_CHARS: number = 300;

export interface BreakEntry {
  subpath: string;
  symbol: string;
  description: string;
}

/** Parsed break-check report.json: its breaking changes, or why it could not be read. */
export type BreakReport =
  | { kind: "ok"; breaks: BreakEntry[] }
  | { kind: "absent" }
  | { kind: "unreadable" };

/** `breaking-change gate: <surface>: <verdict>`, one per classified surface. */
export function verdictLine(surface: string, verdict: string): string {
  return `breaking-change gate: verdict ${surface}: ${verdict}`;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Reads break-check's JSON report (`packages[].changes[]` with `type: "breaking"`). */
export function parseBreakReport(text: string | null | undefined): BreakReport {
  if (text === null || text === undefined) return { kind: "absent" };
  try {
    const r = JSON.parse(text) as { packages?: unknown };
    if (!Array.isArray(r.packages)) return { kind: "unreadable" };
    const breaks: BreakEntry[] = [];
    for (const p of r.packages as { changes?: unknown }[]) {
      if (!p || !Array.isArray(p.changes)) continue;
      for (const c of p.changes as Record<string, unknown>[]) {
        if (!c || c.type !== "breaking") continue;
        breaks.push({
          subpath: str(c.subpath) || ".",
          symbol: str(c.name),
          description: str(c.description),
        });
      }
    }
    return { kind: "ok", breaks };
  } catch {
    return { kind: "unreadable" };
  }
}

/** Lines naming each break (subpath, symbol, description), or a note when the report is unusable. */
export function breakDetailLines(
  report: BreakReport,
  sanitize: (s: string) => string = (s) => s,
): string[] {
  const p = "breaking-change gate:";
  if (report.kind === "absent") {
    return [
      `${p} note: no break-check report.json to read; the exports verdict did not come from a break-check detect run (a removed or retargeted export, or a removed *Schema export).`,
    ];
  }
  if (report.kind === "unreadable") {
    return [
      `${p} note: break-check report.json is unreadable; the individual breaks cannot be listed.`,
    ];
  }
  if (report.breaks.length === 0) {
    return [`${p} note: break-check report.json lists no breaking changes.`];
  }
  return [
    `${p} ${report.breaks.length} breaking export change(s):`,
    ...report.breaks.map(
      (b) =>
        `  ${sanitize(b.subpath)} ${sanitize(b.symbol)}: ${boundedTail(sanitize(b.description).replace(/\s+/g, " "), MAX_DESCRIPTION_CHARS)}`,
    ),
  ];
}

/** One line per file that forces pairing because no classifier covers it. */
export function unclassifiedLines(files: string[]): string[] {
  if (files.length === 0) return [];
  return [
    `breaking-change gate: ${files.length} unclassified file(s) force pairing:`,
    ...files.map((f) => `  ${f}`),
  ];
}
