#!/usr/bin/env bun
/**
 * scripts/check-breaking-change.ts
 *
 * Breaking-change gate (runs in the required `gates` CI job). When a PR
 * touches a contract path declared in .shipwright/contract.json it requires
 * that the change was planned: the PR is linked to a task, and every
 * downstream repo the release conductor lists for this repo has a task that
 * depends on `<task id>@released`.
 *
 * OpenAPI specs (OPENAPI_SPECS) are classified with `oasdiff breaking
 * --fail-on ERR` against the merge-base copy: a clean result needs no
 * pairing, a breaking result applies the pairing rule, and any classifier
 * failure (missing binary, spawn error, unexpected exit) fails closed.
 *
 * Prisma migrations (PRISMA_MIGRATION_DIRS) are classified with squawk: only
 * the migration .sql files added or changed since the merge base are linted
 * (`squawk --reporter json`), and only findings whose rule is in
 * SQUAWK_BREAKING_RULES count as breaking, plus any `CREATE UNIQUE INDEX`
 * on a table the migration does not itself create (checked directly; squawk
 * does not flag it as a unique constraint), plus any data-changing UPDATE,
 * DELETE or TRUNCATE (ON DELETE / ON UPDATE referential actions excepted, as
 * is an unconditional backfill of a column the same migration adds). Lock,
 * downtime and style rules are
 * never consulted: they flag purely additive migrations. A Prisma schema
 * change (PRISMA_SCHEMA_PATHS) is covered when the same PR changes a migration
 * in the same package, and fails the gate when it does not. Any squawk failure
 * (spawn error, unexpected exit, unparseable JSON, syntax error) fails closed.
 *
 * The exported TypeScript surface of lib, runtime and admin/src is classified
 * by scripts/check-breaking-change-exports.ts (declaration emit for the merge
 * base and head, then a pinned break-check): additive and non-breaking
 * changes need no pairing, breaking ones apply the pairing rule, and any
 * emit/break-check failure fails closed. Every classifier must be clean to
 * skip pairing. Paths with no classifier at all keep the touch => pairing rule.
 *
 * Help-catalogue anchors (HELP_CATALOGUE_PATH) are checked in addition: a
 * docs consumer needs a section per anchor, so an anchor added since the merge
 * base applies the pairing rule even though the exported type is unchanged
 * (renames and removals are already breaking for the exported-TS classifier).
 * Summary-only or no changes pass; a file unreadable or unparseable at either
 * revision fails closed.
 *
 * Workspace templates (runtime/workspace{,-codex}/*.template and
 * agent-types/<type>/templates/*) are classified by classifyTemplates: a
 * removed or renamed template file, or a removed required `{{NAME}}`
 * placeholder, is breaking; any other edit (wording, additions, a new file) is
 * non-breaking. An unreadable template at either revision fails closed.
 *
 * runtime/Dockerfile (the base-image contract) is classified by
 * classifyDockerfile: a change is non-breaking only when every changed line is
 * an image reference with the same name and tag and only the @sha256 digest
 * differs. Any other edit needs pairing; a malformed digest or unreadable file
 * fails closed.
 *
 * Major marker: when any classifier verdict is "breaking" (not merely
 * unclassified, clean or failed), the PR must also carry a major marker: a
 * `!` after the type in the title (`feat!:`, `feat(x)!:`) or a
 * `BREAKING CHANGE:` footer line in the body (hasMajorMarker). A missing
 * marker fails the gate next to the pairing result; a missing PR_TITLE or
 * PR_BODY input fails closed. Clean and non-contract PRs never read them.
 *
 * Public repo: output only ever says HOW MANY downstream tasks are missing,
 * never which repos, and no URL or response body is ever printed.
 *
 * Env: GITHUB_EVENT_NAME, GITHUB_REPOSITORY, PR_NUMBER, PR_BASE_SHA,
 * PR_HEAD_SHA, PR_TITLE, PR_BODY (read only for a breaking PR), SHIPWRIGHT_TASK_STORE_URL, SHIPWRIGHT_TASK_STORE_TOKEN,
 * DOWNSTREAM_CONSUMERS_URL, DOWNSTREAM_CONSUMERS_KEY (bearer key for the
 * conductor's /api/consumers; optional, sent when set). Fork PRs receive no secrets: when a contract path
 * changed they fail closed (a maintainer re-runs from a branch in this repo);
 * with no contract change they pass without needing any secret.
 *
 * Usage: bun scripts/check-breaking-change.ts [contractConfigPath]
 */

import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChildOutcome,
  breakDetailLines,
  childTimeoutMs,
  Diagnostics,
  describeSpawn,
  parseBreakReport,
  summarizeOutcome,
  unclassifiedLines,
  verdictLine,
} from "./check-breaking-change-diag.ts";
import {
  type Classification,
  classifyExportedTs,
  isExportedSurfaceInput,
  isIgnorableUnderExportDirs,
  REPORT_FILE,
  realExportsDeps,
} from "./check-breaking-change-exports.ts";

export type { Classification };

/** Gate log written next to report.json in the artifact dir. */
export const GATE_LOG_FILE: string = "breaking-change-gate.log";

export type Task = {
  id: string;
  repo?: string;
  status?: string;
  dependencies?: string[];
};

export interface TaskStoreClient {
  tasksForPr(repo: string, prNumber: number): Promise<Task[]>;
  tasksForRepo(repo: string): Promise<Task[]>;
}
export interface ConsumersClient {
  downstreamRepos(upstream: string): Promise<string[]>;
}

/** Contract paths that have an oasdiff classifier. */
export const OPENAPI_SPECS: readonly string[] = [
  "admin/openapi.json",
  "admin/openapi.platform.json",
  "chat/openapi.json",
];

export type OasdiffOutcome = ChildOutcome;

/** With --fail-on ERR: exit 0 = clean, exit 1 = breaking, anything else = failure. */
export function interpretOasdiff(o: OasdiffOutcome): Classification {
  if (o.error) return "failed";
  if (o.status === 0) return "clean";
  if (o.status === 1) return "breaking";
  return "failed";
}

/**
 * The ONE place that decides which squawk rules count as breaking. Widening
 * the lint later (for example adding lock rules) is a change to this list.
 * Verified against squawk-cli 2.75.0 `--reporter json` rule_name values.
 */
export const SQUAWK_BREAKING_RULES: readonly string[] = [
  "ban-drop-column",
  "ban-drop-table",
  "ban-drop-type",
  "ban-drop-constraint",
  "ban-drop-default",
  "renaming-column",
  "renaming-table",
  "renaming-object",
  "changing-column-type",
  "adding-not-nullable-field",
  "adding-required-field",
  "disallowed-unique-constraint",
  "ban-drop-not-null",
];

/**
 * Pseudo-rule reported for `CREATE UNIQUE INDEX`, the SQL Prisma emits for
 * `@unique` / `@@unique`. squawk 2.75.0 reports that statement only as
 * `require-concurrent-index-creation` (which also flags non-unique indexes),
 * never as `disallowed-unique-constraint`, so the gate checks it directly.
 */
export const UNIQUE_INDEX_RULE: string = "create-unique-index";

/**
 * Pseudo-rule reported for data-changing statements (`UPDATE`, `DELETE`,
 * `TRUNCATE`), which squawk's breaking rules do not flag. Checked directly.
 */
export const DATA_CHANGE_RULE: string = "data-changing-statement";

/**
 * Removes `--` line comments and (nested) block comments, leaving quoted
 * strings, quoted identifiers and dollar-quoted bodies intact. An unterminated
 * comment swallows the rest of the input; Postgres rejects that SQL anyway and
 * squawk reports it as a syntax error, which fails closed.
 */
export function stripSqlComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl;
      out += " ";
    } else if (two === "/*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        const t = sql.slice(i, i + 2);
        if (t === "/*") {
          depth++;
          i += 2;
        } else if (t === "*/") {
          depth--;
          i += 2;
        } else i++;
      }
      out += " ";
    } else if (c === "'" || c === '"') {
      const end = sql.indexOf(c, i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
    } else if (c === "$") {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        const stop = end === -1 ? sql.length : end + tag.length;
        out += sql.slice(i, stop);
        i = stop;
      } else {
        out += c;
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;
const QIDENT = String.raw`${IDENT}(?:\s*\.\s*${IDENT})?`;

/** Postgres identifier folding: unquoted parts lowercase, quoted kept as is. */
function normalizeIdent(q: string): string {
  return [...q.matchAll(new RegExp(IDENT, "g"))]
    .map(([p]) =>
      p.startsWith('"')
        ? p.slice(1, -1).replaceAll('""', '"')
        : p.toLowerCase(),
    )
    .join(".");
}

/**
 * True when the migration (outside comments) creates a unique index on a
 * table that it does not itself create. A unique index on a table created in
 * the same migration (Prisma's `@unique` on a new model) is additive. Any
 * unique index whose target table cannot be parsed counts, as does one on a
 * table created with `IF NOT EXISTS` (it may already exist).
 */
export function hasUniqueIndexCreation(sql: string): boolean {
  const s = stripSqlComments(sql);
  const total = s.match(/\bCREATE\s+UNIQUE\s+INDEX\b/gi)?.length ?? 0;
  if (total === 0) return false;
  const created = new Set(
    [
      ...s.matchAll(
        new RegExp(
          String.raw`\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?!IF\s+NOT\s+EXISTS\b)(${QIDENT})`,
          "gi",
        ),
      ),
    ].map((m) => normalizeIdent(m[1])),
  );
  const targets = [
    ...s.matchAll(
      new RegExp(
        String.raw`\bCREATE\s+UNIQUE\s+INDEX\b[^;]*?\sON\s+(?:ONLY\s+)?(${QIDENT})`,
        "gi",
      ),
    ),
  ].map((m) => normalizeIdent(m[1]));
  if (targets.length !== total) return true; // unparseable: fail closed
  return targets.some((t) => !created.has(t));
}

/**
 * True when the migration (outside comments) changes data: `UPDATE`,
 * `DELETE` or `TRUNCATE`. `ON DELETE` / `ON UPDATE` referential actions are
 * not data changes. The one exemption is an unconditional backfill
 * `UPDATE "T" SET "new" = "other"` of a column the same migration adds with
 * `ADD COLUMN`. Single-quoted strings and quoted identifiers are not scanned.
 */
export function hasDataChange(sql: string): boolean {
  const s = stripSqlComments(sql).replace(/'(?:[^']|'')*'/g, "''");
  const added = new Set(
    [
      ...s.matchAll(
        new RegExp(
          String.raw`\bADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?(${IDENT})`,
          "gi",
        ),
      ),
    ].map((m) => normalizeIdent(m[1])),
  );
  const backfill = new RegExp(
    String.raw`^\s*UPDATE\s+(?:ONLY\s+)?${QIDENT}\s+SET\s+(${IDENT})\s*=\s*${IDENT}\s*$`,
    "i",
  );
  return s.split(";").some((stmt) => {
    const kw = stmt.replace(/"(?:[^"]|"")*"/g, '""');
    if (/\bTRUNCATE\b/i.test(kw)) return true;
    if (/(?<!\bON\s+)\bDELETE\b/i.test(kw)) return true;
    if (!/(?<!\bON\s+)\bUPDATE\b/i.test(kw)) return false;
    const col = backfill.exec(stmt)?.[1];
    return col === undefined || !added.has(normalizeIdent(col));
  });
}

/** Prisma packages: migrations are classified by squawk, schema by coverage. */
export const PRISMA_PACKAGES: readonly {
  name: string;
  migrationsDir: string;
  /** A schema path is a file, or a directory when it has no extension match. */
  schemaPaths: readonly string[];
}[] = [
  {
    name: "admin",
    migrationsDir: "admin/prisma/migrations",
    schemaPaths: ["admin/prisma/schema"],
  },
  {
    name: "chat",
    migrationsDir: "chat/prisma/migrations",
    schemaPaths: ["chat/prisma/schema.prisma"],
  },
];

const underPath = (f: string, p: string) => f === p || f.startsWith(`${p}/`);

/** True for a migration .sql file under a Prisma migrations directory. */
export function isMigrationSql(file: string): boolean {
  return PRISMA_PACKAGES.some(
    (p) => file.startsWith(`${p.migrationsDir}/`) && file.endsWith(".sql"),
  );
}

export type SquawkOutcome = ChildOutcome & { stdout: string };

export type SquawkVerdict =
  | { kind: "failed" }
  | { kind: "clean" }
  | { kind: "breaking"; rules: string[] };

/**
 * squawk exits 1 whenever it reports any finding (even warnings), so the
 * parsed JSON decides, and the exit status is only checked for consistency:
 * 0 with no findings, 1 with findings, anything else fails closed. A
 * `syntax-error` finding means the file was not analysed: fail closed.
 */
export function interpretSquawk(
  o: SquawkOutcome,
  rules: readonly string[] = SQUAWK_BREAKING_RULES,
): SquawkVerdict {
  if (o.error || (o.status !== 0 && o.status !== 1)) return { kind: "failed" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(o.stdout);
  } catch {
    return { kind: "failed" };
  }
  if (!Array.isArray(parsed)) return { kind: "failed" };
  const names: string[] = [];
  for (const f of parsed) {
    const n = (f as { rule_name?: unknown } | null)?.rule_name;
    if (typeof n !== "string" || n === "syntax-error") {
      return { kind: "failed" };
    }
    names.push(n);
  }
  if ((o.status === 0) !== (names.length === 0)) return { kind: "failed" };
  const hits = [...new Set(names.filter((n) => rules.includes(n)))];
  return hits.length > 0
    ? { kind: "breaking", rules: hits }
    : { kind: "clean" };
}

const MAJOR_TITLE = /^\w+(\([^)]*\))?!:/;
const MAJOR_FOOTER = /^BREAKING[ -]CHANGE:/m;

/** True when the title has `!` before the colon or the body has a BREAKING CHANGE footer line. */
export function hasMajorMarker(title: string, body: string): boolean {
  return MAJOR_TITLE.test(title) || MAJOR_FOOTER.test(body.replace(/\r/g, ""));
}

const MAJOR_FIX =
  "add `!` after the type in the PR title (for example `feat!: ...`) or a `BREAKING CHANGE:` footer line in the PR body";

/** Marker failure message for a breaking PR, or null when the marker is present. */
function majorMarkerFailure(
  env: Record<string, string | undefined>,
): string | null {
  const { PR_TITLE: title, PR_BODY: body } = env;
  if (title === undefined || body === undefined) {
    return `breaking-change gate: this PR is breaking but the PR title/body input was unavailable, so the major marker could not be checked; failing closed. To pass: ${MAJOR_FIX}.`;
  }
  if (hasMajorMarker(title, body)) return null;
  return `breaking-change gate: this PR is breaking and needs a major marker: ${MAJOR_FIX}.`;
}

export type Result = { ok: boolean; messages: string[] };

const GENERIC_LOOKUP_FAILURE =
  "breaking-change gate: a contract path changed but the downstream lookup is unavailable (missing configuration or lookup error). Failing closed. Fork PRs receive no secrets; a maintainer must re-run this from a branch in this repository.";

export function parseContractPaths(json: string): string[] {
  const parsed = JSON.parse(json) as { paths?: unknown };
  if (
    !Array.isArray(parsed.paths) ||
    parsed.paths.some((p) => typeof p !== "string")
  ) {
    throw new Error("contract config must have a string[] `paths`");
  }
  return parsed.paths as string[];
}

/** Changed files that equal a declared path or sit beneath a declared directory. */
export function matchContractFiles(files: string[], paths: string[]): string[] {
  const norm = paths.map((p) => p.replace(/\/+$/, ""));
  return files.filter((f) =>
    norm.some((p) => f === p || f.startsWith(`${p}/`)),
  );
}

/**
 * `git diff` args for the changed-file list. `--no-renames` is load-bearing: a
 * renamed template must list its old path (a delete) so classifyTemplates sees
 * it gone at head; with rename detection only the new path would be listed.
 */
export function changedFilesGitArgs(base: string, head: string): string[] {
  return ["diff", "--name-only", "--no-renames", `${base}...${head}`];
}

export function parseDiffNames(output: string): string[] {
  return output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

export function dependsOnReleased(task: Task, ids: string[]): boolean {
  const deps = task.dependencies ?? [];
  return ids.some((id) => deps.includes(`${id}@released`));
}

export interface EvaluateOptions {
  repo: string;
  prNumber: number;
  taskStore: TaskStoreClient;
  consumers: ConsumersClient;
}

export async function evaluate(opts: EvaluateOptions): Promise<Result> {
  try {
    const linked = (
      await opts.taskStore.tasksForPr(opts.repo, opts.prNumber)
    ).filter((t) => t.status !== "cancelled");
    if (linked.length === 0) {
      return {
        ok: false,
        messages: [
          "breaking-change gate: this PR changes a contract path but no task is linked to it. Plan the change via the shipwright plan-session so a task is linked to this PR, with downstream tasks that depend on it @released.",
        ],
      };
    }
    const ids = linked.map((t) => t.id);
    const downstream = [
      ...new Set(await opts.consumers.downstreamRepos(opts.repo)),
    ];
    let missing = 0;
    for (const repo of downstream) {
      const tasks = await opts.taskStore.tasksForRepo(repo);
      if (
        !tasks.some(
          (t) => t.status !== "cancelled" && dependsOnReleased(t, ids),
        )
      ) {
        missing++;
      }
    }
    if (missing > 0) {
      return {
        ok: false,
        messages: [
          `breaking-change gate: ${missing} downstream task(s) missing. Plan a task for each downstream consumer that depends on this PR's task @released.`,
        ],
      };
    }
    return {
      ok: true,
      messages: [
        `breaking-change gate: contract change is covered (${downstream.length} downstream task(s) checked, 0 missing).`,
      ],
    };
  } catch {
    // Never echo the error: it may carry a URL or a response body.
    return { ok: false, messages: [GENERIC_LOOKUP_FAILURE] };
  }
}

async function getJson(url: string, token?: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`lookup failed (${res.status})`);
  return res.json();
}

export function createTaskStoreClient(
  baseUrl: string,
  token: string,
  get: (url: string, token?: string) => Promise<unknown> = getJson,
): TaskStoreClient {
  const base = baseUrl.replace(/\/+$/, "");
  const list = async (query: string): Promise<Task[]> => {
    const out: Task[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const q = cursor
        ? `${query}&cursor=${encodeURIComponent(cursor)}`
        : query;
      const body = (await get(`${base}/tasks?${q}`, token)) as {
        tasks?: Task[];
        nextCursor?: string | null;
      };
      out.push(...(body.tasks ?? []));
      if (!body.nextCursor) return out;
      cursor = body.nextCursor;
    }
    throw new Error("too many pages");
  };
  return {
    tasksForPr: async (repo, n) =>
      (await list(`pr=${n}&repo=${encodeURIComponent(repo)}`)).filter(
        (t) => !t.repo || t.repo === repo,
      ),
    tasksForRepo: (repo) => list(`repo=${encodeURIComponent(repo)}`),
  };
}

export function createConsumersClient(
  baseUrl: string,
  get: (url: string, token?: string) => Promise<unknown> = getJson,
  token?: string,
): ConsumersClient {
  const base = baseUrl.replace(/\/+$/, "");
  return {
    downstreamRepos: async (upstream) => {
      const body = (await get(
        `${base}/api/consumers?upstream=${encodeURIComponent(upstream)}`,
        token || undefined,
      )) as unknown;
      // Fail closed on contract drift: anything but an array (or an object
      // whose `consumers` is an array) must not resolve to "no consumers".
      const raw: unknown = Array.isArray(body)
        ? body
        : body && typeof body === "object"
          ? (body as { consumers?: unknown }).consumers
          : undefined;
      if (!Array.isArray(raw)) throw new Error("unexpected consumers shape");
      return raw.map((c) => {
        const r =
          typeof c === "string"
            ? c
            : c && typeof c === "object"
              ? (c as { repo?: unknown }).repo
              : undefined;
        if (typeof r !== "string" || r.length === 0) {
          throw new Error("unexpected consumer entry");
        }
        return r;
      });
    },
  };
}

export interface OpenApiDeps {
  mergeBase?: (base: string, head: string) => string;
  readSpec?: (rev: string, path: string) => string | null;
  oasdiff?: (baseSpec: string, headSpec: string) => OasdiffOutcome;
  diag?: Diagnostics;
}

export function classifyOpenApi(
  specs: string[],
  base: string,
  head: string,
  deps: OpenApiDeps,
): Classification {
  const { mergeBase, readSpec, oasdiff, diag } = deps;
  if (!mergeBase || !readSpec || !oasdiff) {
    diag?.fail("oasdiff", undefined, "OpenAPI classifier dependency missing");
    return "failed";
  }
  try {
    const mb = mergeBase(base, head);
    let breaking = false;
    for (const path of specs) {
      const before = readSpec(mb, path);
      if (before === null) continue; // new spec: nothing to break
      const after = readSpec(head, path);
      if (after === null) {
        breaking = true; // spec removed
        continue;
      }
      const outcome = diag
        ? diag.time("oasdiff", () => oasdiff(before, after))
        : oasdiff(before, after);
      const c = interpretOasdiff(outcome);
      if (c === "failed") {
        diag?.fail("oasdiff", outcome, "oasdiff failed or exited unexpectedly");
        return "failed";
      }
      if (c === "breaking") breaking = true;
    }
    return breaking ? "breaking" : "clean";
  } catch (err) {
    diag?.failWith(err, "oasdiff");
    return "failed";
  }
}

/** Help-tooltip catalogue whose anchors docs consumers link to. */
export const HELP_CATALOGUE_PATH: string =
  "admin/src/admin-ui-help-catalogue.ts";

/**
 * Anchor values inside the HELP_CATALOGUE object literal, or null when the
 * declaration or its anchors cannot be found.
 */
export function parseHelpAnchors(source: string): Set<string> | null {
  const start = source.search(/export const HELP_CATALOGUE\b/);
  if (start === -1) return null;
  const rest = source.slice(start);
  // The literal ends at the first closing brace in column 0 (formatted code).
  const end = rest.search(/\n\}/);
  const body = end === -1 ? rest : rest.slice(0, end);
  const anchors = new Set<string>();
  for (const m of body.matchAll(/^\s*anchor:\s*(["'])([^"'\\\n]*)\1/gm)) {
    anchors.add(m[2] as string);
  }
  return anchors.size > 0 ? anchors : null;
}

/** "breaking" when an anchor was added, "clean" when none was, else "failed". */
function classifyHelpAnchors(
  base: string,
  head: string,
  deps: {
    mergeBase?: (base: string, head: string) => string;
    readSpec?: (rev: string, path: string) => string | null;
  },
): Classification {
  const { mergeBase, readSpec } = deps;
  if (!mergeBase || !readSpec) return "failed";
  try {
    const before = readSpec(mergeBase(base, head), HELP_CATALOGUE_PATH);
    const after = readSpec(head, HELP_CATALOGUE_PATH);
    if (before === null || after === null) return "failed";
    const was = parseHelpAnchors(before);
    const now = parseHelpAnchors(after);
    if (!was || !now) return "failed";
    for (const a of now) if (!was.has(a)) return "breaking";
    return "clean";
  } catch {
    return "failed";
  }
}

/** Workspace template files: runtime/workspace{,-codex}/*.template, agent-types/<type>/templates/*. */
const TEMPLATE_FILE =
  /^(?:runtime\/workspace(?:-codex)?\/[^/]+\.template|agent-types\/[^/]+\/templates\/[^/]+)$/;

export function isTemplateFile(file: string): boolean {
  return TEMPLATE_FILE.test(file);
}

/** Required placeholders: `{{NAME}}` tokens (whitespace inside the braces ignored). */
export function templatePlaceholders(source: string): Set<string> {
  const out = new Set<string>();
  for (const m of source.matchAll(/\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g)) {
    out.add(m[1] as string);
  }
  return out;
}

export interface TemplateDeps {
  mergeBase?: (base: string, head: string) => string;
  readSpec?: (rev: string, path: string) => string | null;
}

/**
 * "breaking" when a template file is gone at head (deleted or renamed: the
 * changed-file list carries both paths) or lost a placeholder it had at the
 * merge base; "clean" for any other edit or a new file; "failed" on error.
 * Callers must list renames as a delete plus an add (`--no-renames`).
 */
export function classifyTemplates(
  files: string[],
  base: string,
  head: string,
  deps: TemplateDeps,
): Classification {
  const { mergeBase, readSpec } = deps;
  if (!mergeBase || !readSpec) return "failed";
  try {
    const mb = mergeBase(base, head);
    let verdict: Classification = "clean";
    for (const f of files) {
      const before = readSpec(mb, f);
      const after = readSpec(head, f);
      if (before === null) continue; // new file
      if (after === null) {
        verdict = "breaking";
        continue;
      }
      const now = templatePlaceholders(after);
      for (const p of templatePlaceholders(before)) {
        if (!now.has(p)) verdict = "breaking";
      }
    }
    return verdict;
  } catch {
    return "failed";
  }
}

/** The base-image contract file: unclassified unless a change is digest-only. */
export const RUNTIME_DOCKERFILE: string = "runtime/Dockerfile";

const DIGEST = /@sha256:[0-9a-f]{64}$/;
const IMAGE_REF_LINE =
  /^(\s*(?:FROM\s+(?:--\S+\s+)*|COPY\s+(?:--\S+\s+)*--from=))(\S+?)(@sha256:[^\s@]*)((?:\s.*)?)$/i;

/**
 * "digest-only" when the file differs from the merge base and every changed
 * line is an image reference (a `FROM` or `COPY --from=` line) whose name,
 * tag and trailing text are unchanged and only the `@sha256:` digest differs.
 * "needs-pairing" for any other change (new tag, ARG, stage, edits outside
 * image references, a file added or deleted, identical content). "failed"
 * when a changed line carries a malformed digest or the file cannot be read.
 */
export type DockerfileVerdict = "digest-only" | "needs-pairing" | "failed";

export function classifyDockerfile(
  base: string,
  head: string,
  deps: TemplateDeps,
): DockerfileVerdict {
  const { mergeBase, readSpec } = deps;
  if (!mergeBase || !readSpec) return "failed";
  try {
    const before = readSpec(mergeBase(base, head), RUNTIME_DOCKERFILE);
    const after = readSpec(head, RUNTIME_DOCKERFILE);
    if (before === null || after === null) return "needs-pairing";
    const a = before.split("\n");
    const b = after.split("\n");
    if (a.length !== b.length) return "needs-pairing";
    let changed = 0;
    for (let i = 0; i < a.length; i++) {
      const x = a[i] as string;
      const y = b[i] as string;
      if (x === y) continue;
      changed++;
      const mx = IMAGE_REF_LINE.exec(x.replace(/\r$/, ""));
      const my = IMAGE_REF_LINE.exec(y.replace(/\r$/, ""));
      if (!mx || !my) return "needs-pairing";
      if (mx[1] !== my[1] || mx[2] !== my[2] || mx[4] !== my[4]) {
        return "needs-pairing";
      }
      if (!DIGEST.test(mx[3] as string) || !DIGEST.test(my[3] as string)) {
        return "failed";
      }
    }
    return changed > 0 ? "digest-only" : "needs-pairing";
  } catch {
    return "failed";
  }
}

function classifyExportsTs(
  base: string,
  head: string,
  deps: {
    mergeBase?: (base: string, head: string) => string;
    exportsClassifier?: (
      mergeBase: string,
      head: string,
      diag?: Diagnostics,
    ) => Classification;
    diag?: Diagnostics;
  },
): Classification {
  if (!deps.mergeBase || !deps.exportsClassifier) {
    deps.diag?.fail(
      "exports classify",
      undefined,
      "exports classifier dependency missing",
    );
    return "failed";
  }
  try {
    return deps.exportsClassifier(deps.mergeBase(base, head), head, deps.diag);
  } catch (err) {
    deps.diag?.failWith(err, "exports classify");
    return "failed";
  }
}

/**
 * squawk drops findings named by in-SQL suppression comments
 * (`-- squawk-ignore <rule>`, `-- squawk-ignore-file`, also in block comments),
 * which would let a breaking migration pass as clean. Any such comment in a
 * changed migration fails the gate closed. Matched case-insensitively, which
 * is wider than squawk's own (case-sensitive) parser.
 */
export function hasSquawkSuppression(sql: string): boolean {
  return /squawk-ignore/i.test(sql);
}

/**
 * Lints each changed migration (as of head) with squawk. Deleted files are
 * skipped. A migration carrying a squawk suppression comment fails closed.
 */
function classifyMigrations(
  files: string[],
  head: string,
  deps: {
    readSpec?: (rev: string, path: string) => string | null;
    squawk?: (sql: string) => SquawkOutcome;
    diag?: Diagnostics;
  },
): { verdict: Classification; rules: string[]; suppressed?: boolean } {
  const { readSpec, squawk, diag } = deps;
  if (!readSpec || !squawk) {
    diag?.fail("squawk", undefined, "squawk classifier dependency missing");
    return { verdict: "failed", rules: [] };
  }
  const rules = new Set<string>();
  try {
    for (const path of files) {
      const sql = readSpec(head, path);
      if (sql === null) continue; // deleted: nothing to apply
      if (hasSquawkSuppression(sql)) {
        return { verdict: "failed", rules: [], suppressed: true };
      }
      const outcome = diag
        ? diag.time("squawk", () => squawk(sql))
        : squawk(sql);
      const v = interpretSquawk(outcome);
      if (v.kind === "failed") {
        diag?.fail(
          "squawk",
          outcome,
          "squawk failed, exited unexpectedly or produced output that could not be interpreted",
        );
        return { verdict: "failed", rules: [] };
      }
      if (v.kind === "breaking") for (const r of v.rules) rules.add(r);
      if (hasUniqueIndexCreation(sql)) rules.add(UNIQUE_INDEX_RULE);
      if (hasDataChange(sql)) rules.add(DATA_CHANGE_RULE);
    }
  } catch (err) {
    diag?.failWith(err, "squawk");
    return { verdict: "failed", rules: [] };
  }
  return { verdict: rules.size > 0 ? "breaking" : "clean", rules: [...rules] };
}

/** Prisma schema files in `files` whose package has no changed migration. */
export function uncoveredSchemaFiles(
  files: string[],
  changedMigrations: string[],
): string[] {
  return files.filter((f) => {
    const pkg = PRISMA_PACKAGES.find((p) =>
      p.schemaPaths.some((sp) => underPath(f, sp)),
    );
    if (!pkg) return false;
    return !changedMigrations.some((m) =>
      m.startsWith(`${pkg.migrationsDir}/`),
    );
  });
}

const isSchemaFile = (f: string) =>
  PRISMA_PACKAGES.some((p) => p.schemaPaths.some((sp) => underPath(f, sp)));

export interface RunOptions {
  changedFiles: (base: string, head: string) => string[];
  contractPaths: string[];
  /** Merge base of base and head (not the base branch tip). */
  mergeBase?: (base: string, head: string) => string;
  /** File content at a revision, or null when absent there. */
  readSpec?: (rev: string, path: string) => string | null;
  /** Runs `oasdiff breaking <base> <head> --fail-on ERR` on the two contents. */
  oasdiff?: (baseSpec: string, headSpec: string) => OasdiffOutcome;
  /**
   * Classifies the exported TypeScript surface of lib, runtime and admin
   * between the merge base and head (declaration emit + break-check).
   */
  exportsClassifier?: (
    mergeBase: string,
    head: string,
    diag?: Diagnostics,
  ) => Classification;
  /** Raw break-check report.json text, or null when absent; read only for a breaking exports verdict. */
  readReport?: () => string | null;
  /** Collects phase timings and failure detail; created per run when absent. */
  diag?: Diagnostics;
  /** Runs `squawk --reporter json` on one migration's SQL. */
  squawk?: (sql: string) => SquawkOutcome;
  makeClients?: (e: Record<string, string | undefined>) => {
    taskStore: TaskStoreClient;
    consumers: ConsumersClient;
  };
}

/** Runs the gate and appends the failure detail (on a failed verdict) and per-phase timings. */
export async function run(
  env: Record<string, string | undefined>,
  deps: RunOptions,
): Promise<{ code: number; messages: string[] }> {
  const diag =
    deps.diag ?? new Diagnostics({ env, timeoutMs: childTimeoutMs(env) });
  const r = await runGate(env, { ...deps, diag }, diag);
  return {
    code: r.code,
    messages: [
      ...r.messages,
      ...(r.code === 0 ? [] : diag.failureLines()),
      ...diag.timingLines(),
    ],
  };
}

async function runGate(
  env: Record<string, string | undefined>,
  deps: RunOptions,
  diag: Diagnostics,
): Promise<{ code: number; messages: string[] }> {
  if (env.GITHUB_EVENT_NAME !== "pull_request") {
    return {
      code: 0,
      messages: ["breaking-change gate: not a pull request; skipped."],
    };
  }
  const base = env.PR_BASE_SHA;
  const head = env.PR_HEAD_SHA;
  if (!base || !head) {
    return {
      code: 1,
      messages: [
        "breaking-change gate: base/head SHA missing; failing closed.",
      ],
    };
  }
  let touched: string[];
  try {
    // Tests, fixtures, test-support and .d.ts files beneath the exported-source
    // dirs, are not contract changes.
    // Other non-TS files there (JSON tokens, assets, runtime/Dockerfile) stay
    // touched and, unclassified, need pairing.
    touched = matchContractFiles(
      deps.changedFiles(base, head),
      deps.contractPaths,
    ).filter((f) => !isIgnorableUnderExportDirs(f));
  } catch {
    return {
      code: 1,
      messages: [
        "breaking-change gate: could not compute the diff; failing closed.",
      ],
    };
  }
  if (touched.length === 0) {
    return {
      code: 0,
      messages: [
        "breaking-change gate: no contract paths changed; unaffected.",
      ],
    };
  }
  const specs = touched.filter((f) => OPENAPI_SPECS.includes(f));
  const migrations = touched.filter(isMigrationSql);
  const schemas = touched.filter(isSchemaFile);
  const tsInputs = touched.filter(isExportedSurfaceInput);
  const templates = touched.filter(isTemplateFile);
  // A schema change is classified by a migration in its package (deleted
  // migrations do not count: they are not applied). Without one it is
  // unclassified and needs the normal pairing rule.
  const present = migrations.filter((m) => {
    try {
      return deps.readSpec?.(head, m) != null;
    } catch {
      return false;
    }
  });
  const uncovered = uncoveredSchemaFiles(schemas, present);
  // runtime/Dockerfile carries the base-image contract: only a digest-only
  // change (Renovate pin or refresh) is classified, everything else pairs.
  let dockerfileDigestOnly = false;
  if (touched.includes(RUNTIME_DOCKERFILE)) {
    const v = classifyDockerfile(base, head, deps);
    if (v === "failed") {
      return {
        code: 1,
        messages: [
          "breaking-change gate: could not classify the runtime/Dockerfile change (unreadable file or malformed image digest); failing closed.",
        ],
      };
    }
    dockerfileDigestOnly = v === "digest-only";
  }
  const unclassified = touched.filter(
    (f) =>
      !(dockerfileDigestOnly && f === RUNTIME_DOCKERFILE) &&
      !specs.includes(f) &&
      !migrations.includes(f) &&
      !isExportedSurfaceInput(f) &&
      !templates.includes(f) &&
      (!isSchemaFile(f) || uncovered.includes(f)),
  );
  const lines: string[] = [];
  let isBreaking = false;
  const failClosed = (message: string) => ({
    code: 1,
    messages: [...lines, message],
  });
  if (unclassified.length > 0) lines.push(...unclassifiedLines(unclassified));
  if (unclassified.length === 0) {
    const verdicts: Classification[] = [];
    const clean: string[] = [];
    if (specs.length > 0) {
      const v = classifyOpenApi(specs, base, head, deps);
      lines.push(verdictLine("OpenAPI", v));
      if (v === "failed") {
        return failClosed(
          "breaking-change gate: could not classify the OpenAPI change (classifier unavailable or errored); failing closed.",
        );
      }
      verdicts.push(v);
      clean.push(
        "breaking-change gate: OpenAPI change is non-breaking; no pairing needed.",
      );
    }
    if (migrations.length > 0) {
      const mg = classifyMigrations(migrations, head, deps);
      lines.push(verdictLine("migrations", mg.verdict));
      if (mg.verdict === "failed" && mg.suppressed) {
        return failClosed(
          "breaking-change gate: a changed Prisma migration contains a squawk-ignore comment; suppressions are not allowed in classified migrations. Remove it so the migration can be classified. Failing closed.",
        );
      }
      if (mg.verdict === "failed") {
        return failClosed(
          "breaking-change gate: could not classify the Prisma migration change (squawk unavailable or errored); failing closed.",
        );
      }
      verdicts.push(mg.verdict);
      clean.push(
        "breaking-change gate: Prisma migration change is non-breaking; no pairing needed.",
      );
    }
    if (tsInputs.length > 0) {
      const v = classifyExportsTs(base, head, deps);
      lines.push(verdictLine("exports", v));
      if (v === "breaking") {
        let text: string | null = null;
        try {
          text = deps.readReport?.() ?? null;
        } catch {
          text = null;
        }
        lines.push(
          ...breakDetailLines(parseBreakReport(text), (t) => diag.sanitize(t)),
        );
      }
      if (v === "failed") {
        return failClosed(
          "breaking-change gate: could not classify the exported TypeScript surface (declaration emit or break-check unavailable or errored); failing closed.",
        );
      }
      verdicts.push(v);
      clean.push(
        "breaking-change gate: exported TypeScript surface change is non-breaking; no pairing needed.",
      );
    }
    if (templates.length > 0) {
      const v = classifyTemplates(templates, base, head, deps);
      lines.push(verdictLine("templates", v));
      if (v === "failed") {
        return failClosed(
          "breaking-change gate: could not read the workspace templates at the merge base or head; failing closed.",
        );
      }
      verdicts.push(v);
      clean.push(
        "breaking-change gate: workspace template change is non-breaking; no pairing needed.",
      );
    }
    if (dockerfileDigestOnly) {
      lines.push(verdictLine("runtime/Dockerfile", "digest-only"));
      verdicts.push("clean");
      clean.push(
        "breaking-change gate: runtime/Dockerfile change only updates image digests; no pairing needed.",
      );
    }
    if (touched.includes(HELP_CATALOGUE_PATH)) {
      const v = classifyHelpAnchors(base, head, deps);
      lines.push(verdictLine("help anchors", v));
      if (v === "failed") {
        return failClosed(
          "breaking-change gate: could not read or parse the help catalogue anchors at the merge base or head; failing closed.",
        );
      }
      verdicts.push(v);
      clean.push(
        "breaking-change gate: help catalogue adds no anchors; no pairing needed.",
      );
    }
    isBreaking = verdicts.includes("breaking");
    if (verdicts.every((v) => v === "clean")) {
      return {
        code: 0,
        messages: [
          `${touched.length} contract file(s) changed.`,
          ...lines,
          ...clean,
        ],
      };
    }
  }
  const markerFailure = isBreaking ? majorMarkerFailure(env) : null;
  const markerLines = markerFailure === null ? [] : [markerFailure];
  const prNumber = Number(env.PR_NUMBER);
  const {
    SHIPWRIGHT_TASK_STORE_URL: tsUrl,
    SHIPWRIGHT_TASK_STORE_TOKEN: tsToken,
    DOWNSTREAM_CONSUMERS_URL: cUrl,
    DOWNSTREAM_CONSUMERS_KEY: cKey,
    GITHUB_REPOSITORY: repo,
  } = env;
  if (
    !tsUrl ||
    !tsToken ||
    !cUrl ||
    !repo ||
    !Number.isInteger(prNumber) ||
    prNumber <= 0
  ) {
    return { code: 1, messages: [GENERIC_LOOKUP_FAILURE, ...markerLines] };
  }
  const clients = deps.makeClients?.(env) ?? {
    taskStore: createTaskStoreClient(tsUrl, tsToken),
    consumers: createConsumersClient(cUrl, getJson, cKey),
  };
  const result = await diag.timeAsync("downstream lookup", () =>
    evaluate({ repo, prNumber, ...clients }),
  );
  return {
    code: result.ok && markerFailure === null ? 0 : 1,
    messages: [
      `${touched.length} contract file(s) changed.`,
      ...lines,
      ...result.messages,
      ...markerLines,
    ],
  };
}

if (import.meta.main) {
  const { spawnSync } = await import("node:child_process");
  const timeout = childTimeoutMs(process.env);
  const diag = new Diagnostics({ env: process.env, timeoutMs: timeout });
  // Every child gets the timeout and a SIGKILL on expiry; output is captured, never inherited.
  const child = { timeout, killSignal: "SIGKILL" as const };
  // CI artifact dir: receives break-check's report.json and the gate log.
  const artifactDir = process.env.BREAKING_CHANGE_ARTIFACT_DIR || undefined;
  const exportsDeps = await realExportsDeps(process.cwd(), process.env, diag);
  if (artifactDir) {
    mkdirSync(artifactDir, { recursive: true });
    exportsDeps.reportDir = artifactDir;
  }
  const configPath = process.argv[2] ?? ".shipwright/contract.json";
  const { code, messages } = await run(process.env, {
    diag,
    readReport: () => {
      if (!artifactDir) return null;
      try {
        return readFileSync(join(artifactDir, REPORT_FILE), "utf8");
      } catch {
        return null;
      }
    },
    contractPaths: parseContractPaths(readFileSync(configPath, "utf8")),
    mergeBase: (base, head) => {
      const r = spawnSync("git", ["merge-base", base, head], {
        encoding: "utf8",
        ...child,
      });
      if (r.status !== 0) {
        throw new Error(
          `git merge-base failed (${summarizeOutcome(describeSpawn(r))})`,
        );
      }
      return r.stdout.trim();
    },
    readSpec: (rev, path) => {
      const r = spawnSync("git", ["show", `${rev}:${path}`], {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        ...child,
      });
      if (r.status === 0) return r.stdout;
      const exists = spawnSync("git", ["cat-file", "-e", `${rev}:${path}`], {
        ...child,
      });
      if (exists.status !== 0) return null; // absent at that revision
      throw new Error(
        `git show failed (${summarizeOutcome(describeSpawn(r))})`,
      );
    },
    exportsClassifier: (mb, head) =>
      classifyExportedTs(mb, head, {
        ...exportsDeps,
        diag,
        checkAll: process.env.BREAK_CHECK_ALL === "1",
      }),
    squawk: (sql) => {
      const dir = mkdtempSync(join(tmpdir(), "squawk-"));
      try {
        const file = join(dir, "migration.sql");
        writeFileSync(file, sql);
        // Pin an empty config and run outside the repo so a PR-added
        // .squawk.toml (excluded_rules etc.) cannot mute breaking rules.
        const config = join(dir, "squawk.toml");
        writeFileSync(config, "");
        const r = spawnSync(
          "squawk",
          ["--config", config, "--reporter", "json", file],
          { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, cwd: dir, ...child },
        );
        return { ...describeSpawn(r), stdout: r.stdout ?? "" };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    oasdiff: (baseSpec, headSpec) => {
      const dir = mkdtempSync(join(tmpdir(), "oasdiff-"));
      try {
        const a = join(dir, "base.json");
        const b = join(dir, "head.json");
        writeFileSync(a, baseSpec);
        writeFileSync(b, headSpec);
        const r = spawnSync("oasdiff", ["breaking", a, b, "--fail-on", "ERR"], {
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
          ...child,
        });
        return describeSpawn(r);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    changedFiles: (base, head) => {
      const r = spawnSync("git", changedFilesGitArgs(base, head), {
        encoding: "utf8",
        ...child,
      });
      if (r.status !== 0) {
        throw new Error(
          `git diff failed (${summarizeOutcome(describeSpawn(r))})`,
        );
      }
      return parseDiffNames(r.stdout);
    },
  });
  for (const m of messages) console.log(m);
  const text = `${messages.join("\n")}\n`;
  if (artifactDir) {
    try {
      writeFileSync(join(artifactDir, GATE_LOG_FILE), text);
    } catch {
      // best effort: the log is an artifact, not the verdict
    }
  }
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    try {
      appendFileSync(
        summary,
        `### Breaking-change gate\n\n\`\`\`\n${text}\`\`\`\n`,
      );
    } catch {
      // best effort
    }
  }
  process.exit(code);
}
