/**
 * runtime/credential-broker-gh.ts
 *
 * The `gh` route kind of the credential broker. The `gh` wrapper
 * (scripts/bin/gh) forwards argv and cwd with `POST /<route>/exec` (JSON
 * `{argv, cwd, owner?}`); the broker checks the command against an allowlist,
 * runs the real `gh` with the owner's token as its only credential, and
 * streams stdout, stderr and the exit code back as binary frames
 * (credential-broker-gh-frames.ts). Credentials are redacted from both
 * streams. stdin is not forwarded: the command sees an empty stdin.
 *
 * Policy (fail closed: anything not listed, or not understood, is denied):
 *  - Forms: `pr` (create view checks merge list status diff comment review
 *    ready edit close reopen update-branch), `issue` (create view list
 *    comment edit close reopen status), `run` (view list watch rerun cancel),
 *    `repo view`, and `api`. Everything else (`auth`, `secret`, `ssh-key`,
 *    `gpg-key`, `repo delete|edit|...`, `workflow`, `release`, `config`,
 *    `alias`, `extension`, `codespace`, `pr checkout`, ...) is denied.
 *    `pr checkout` needs local git credentials; use the git route.
 *  - Flags are checked against a per-form table; an unknown flag denies the
 *    command. Flags that need a terminal or the broker host (`--web`,
 *    `--editor`, `--recover`) are not in the tables. Flags that would read a
 *    broker-host file or evaluate an expression with the token in gh's env
 *    are denied with a reason: `--body-file`, `api --input`, `api -F k=@file`,
 *    `--jq` (the gh wrapper applies it locally, see splitGhJqFilter) and the
 *    output `--template`. A `--search` naming `repo:`/`org:`/`user:`/`owner:`
 *    is denied, as GitHub would OR it with the scoped repo.
 *  - `api`: exactly one relative endpoint under `repos/`, `orgs/`, `users/`,
 *    `search/` or `rate_limit`; no `graphql`, absolute URL, placeholder,
 *    `--hostname`, or header other than Accept and X-GitHub-Api-Version. The
 *    method is the explicit one, else POST when fields are given (as gh
 *    does), else GET. A non-GET method is allowed only on the WRITE_RULES
 *    paths of a repo.
 *  - cwd: must be inside the agent workspace (`workspaceDir`, symlinks
 *    resolved); without one every command is denied.
 *  - Methods: a read-only form needs GET (or `*`) in `policy.methods`; a
 *    mutating form needs `*` or a mutating method.
 *  - Repo scope: `policy.paths` are repo patterns exactly as for the git kind
 *    (`/<owner>/<repo>`, `/<owner>/*`, `/<owner>/**`, case-insensitive). The
 *    target is `-R/--repo`, the `repo view` argument or the `repos/<o>/<r>`
 *    path. `orgs/<o>` and `users/<o>` need whole-owner scope (`/<o>/*` or
 *    `/<o>/**`), `search/` needs whole-scope (`/**`). With no explicit
 *    target (`pr`, `issue`, `run`, `repo view` in a directory) the broker
 *    asks gh itself which repo the cwd resolves to and checks that against
 *    the scope; an unresolvable cwd is denied, and the resolved repo is
 *    pinned as GH_REPO for the run. URL arguments
 *    (`gh pr view https://...`) are denied, as they could name another repo.
 *  - Token: the target repo's owner, else the client's owner hint
 *    ($SHIPWRIGHT_GH_OWNER); `github-app` routes take it from the AppTokenStore.
 *  - Env of the real gh: GH_TOKEN plus the broker's own PATH (without the
 *    wrapper directory, so gh never resolves back to scripts/bin/gh), HOME,
 *    locale, certificates and proxies; no system or global git config, and
 *    command-line git config that disables program-running keys of the
 *    repo-local config (GH_GIT_CONFIG_OVERRIDES).
 *
 * Audit lines carry the matched form (`pr view`) and never an argument,
 * flag value, endpoint or body.
 */

import { realpathSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type {
  BrokerRoute,
  CredentialBrokerDecision,
} from "./credential-broker.ts";
import type { AppTokenStore } from "./credential-broker-app-tokens.ts";
import {
  encodeGhExitFrame,
  encodeGhFrame,
  GH_FRAME_MAX_PAYLOAD,
  GH_FRAME_STDERR,
  GH_FRAME_STDOUT,
  GH_FRAMES_CONTENT_TYPE,
} from "./credential-broker-gh-frames.ts";
import {
  type CredentialRoutePolicy,
  policyAllows,
} from "./credential-broker-policy.ts";
import type { CredentialRedactor } from "./credential-broker-redact.ts";

// ─── Flag tables ──────────────────────────────────────────────────────────────

interface FlagSpec {
  /** Short flag char to long name. */
  short: Map<string, string>;
  /** Long name to "takes a value". */
  long: Map<string, boolean>;
}

/** `"R/repo= web w/foo"`: `x/name` has a short alias, a trailing `=` takes a value. */
function spec(text: string): FlagSpec {
  const out: FlagSpec = { short: new Map(), long: new Map() };
  for (const token of `h/help ${text}`.split(/\s+/).filter(Boolean)) {
    const takesValue = token.endsWith("=");
    const body = takesValue ? token.slice(0, -1) : token;
    const slash = body.indexOf("/");
    const name = slash === 1 ? body.slice(2) : body;
    if (slash === 1) out.short.set(body[0] as string, name);
    out.long.set(name, takesValue);
  }
  return out;
}

// `--jq`, `--template`, `--body-file` and (on `api`) `--input` are parsed so
// they can be refused with a clear reason (see hostSideFlagReason).
const JSON_FLAGS = "json= q/jq= t/template=";
const BODY_FLAGS = "b/body= F/body-file=";

interface FormDef {
  write: boolean;
  flags: FlagSpec;
  /** `repo view` takes the repo as a positional. */
  repoPositional?: boolean;
}

const FORMS: Record<string, FormDef> = {
  "pr create": {
    write: true,
    flags: spec(
      `R/repo= a/assignee= B/base= ${BODY_FLAGS} d/draft f/fill fill-first fill-verbose H/head= l/label= m/milestone= no-maintainer-edit p/project= r/reviewer= T/template= t/title= dry-run`,
    ),
  },
  "pr view": { write: false, flags: spec(`R/repo= c/comments ${JSON_FLAGS}`) },
  "pr checks": {
    write: false,
    flags: spec(`R/repo= watch fail-fast i/interval= required ${JSON_FLAGS}`),
  },
  "pr merge": {
    write: true,
    flags: spec(
      `R/repo= admin auto disable-auto ${BODY_FLAGS} d/delete-branch match-head-commit= m/merge r/rebase s/squash t/subject=`,
    ),
  },
  "pr list": {
    write: false,
    flags: spec(
      `R/repo= app= a/assignee= A/author= B/base= d/draft H/head= l/label= L/limit= S/search= s/state= ${JSON_FLAGS}`,
    ),
  },
  "pr status": {
    write: false,
    flags: spec(`R/repo= c/conflict-status ${JSON_FLAGS}`),
  },
  "pr diff": {
    write: false,
    flags: spec("R/repo= color= name-only patch"),
  },
  "pr comment": {
    write: true,
    flags: spec(
      `R/repo= ${BODY_FLAGS} e/edit-last delete-last yes create-if-none`,
    ),
  },
  "pr review": {
    write: true,
    flags: spec(`R/repo= a/approve ${BODY_FLAGS} c/comment r/request-changes`),
  },
  "pr ready": { write: true, flags: spec("R/repo= undo") },
  "pr edit": {
    write: true,
    flags: spec(
      `R/repo= add-assignee= add-label= add-project= add-reviewer= B/base= ${BODY_FLAGS} m/milestone= remove-assignee= remove-label= remove-project= remove-reviewer= t/title=`,
    ),
  },
  "pr close": {
    write: true,
    flags: spec("R/repo= c/comment= d/delete-branch"),
  },
  "pr reopen": { write: true, flags: spec("R/repo= c/comment=") },
  "pr update-branch": { write: true, flags: spec("R/repo= rebase") },
  "issue create": {
    write: true,
    flags: spec(
      `R/repo= a/assignee= ${BODY_FLAGS} l/label= m/milestone= p/project= T/template= t/title=`,
    ),
  },
  "issue view": {
    write: false,
    flags: spec(`R/repo= c/comments ${JSON_FLAGS}`),
  },
  "issue list": {
    write: false,
    flags: spec(
      `R/repo= app= a/assignee= A/author= l/label= L/limit= m/milestone= mention= S/search= s/state= ${JSON_FLAGS}`,
    ),
  },
  "issue comment": {
    write: true,
    flags: spec(
      `R/repo= ${BODY_FLAGS} e/edit-last delete-last yes create-if-none`,
    ),
  },
  "issue edit": {
    write: true,
    flags: spec(
      `R/repo= add-assignee= add-label= add-project= ${BODY_FLAGS} m/milestone= remove-assignee= remove-label= remove-milestone remove-project= t/title=`,
    ),
  },
  "issue close": {
    write: true,
    flags: spec("R/repo= c/comment= r/reason="),
  },
  "issue reopen": { write: true, flags: spec("R/repo= c/comment=") },
  "issue status": { write: false, flags: spec(`R/repo= ${JSON_FLAGS}`) },
  "run view": {
    write: false,
    flags: spec(
      `R/repo= a/attempt= exit-status j/job= log log-failed v/verbose ${JSON_FLAGS}`,
    ),
  },
  "run list": {
    write: false,
    flags: spec(
      `R/repo= a/all b/branch= c/commit= created= e/event= L/limit= s/status= u/user= w/workflow= ${JSON_FLAGS}`,
    ),
  },
  "run watch": {
    write: false,
    flags: spec("R/repo= exit-status i/interval= compact"),
  },
  "run rerun": {
    write: true,
    flags: spec("R/repo= failed j/job= debug"),
  },
  "run cancel": { write: true, flags: spec("R/repo= force") },
  "repo view": {
    write: false,
    flags: spec(`b/branch= ${JSON_FLAGS}`),
    repoPositional: true,
  },
};

const ALIASES: Record<string, string> = {
  "pr new": "pr create",
  "pr ls": "pr list",
  "issue new": "issue create",
  "issue ls": "issue list",
  "run ls": "run list",
};

const API_FLAGS = spec(
  "X/method= f/raw-field= F/field= H/header= q/jq= t/template= i/include paginate slurp silent verbose cache= input=",
);

/** Repo-scoped REST writes `gh api` may make (path below `repos/<o>/<r>/`). */
const WRITE_RULES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^issues$/ },
  { method: "PATCH", path: /^issues\/\d+$/ },
  { method: "POST", path: /^issues\/\d+\/comments$/ },
  { method: "POST", path: /^issues\/\d+\/labels$/ },
  { method: "POST", path: /^pulls$/ },
  { method: "PATCH", path: /^pulls\/\d+$/ },
  { method: "POST", path: /^pulls\/\d+\/comments$/ },
  { method: "POST", path: /^pulls\/\d+\/comments\/\d+\/replies$/ },
  { method: "POST", path: /^pulls\/\d+\/reviews$/ },
  { method: "POST", path: /^pulls\/\d+\/reviews\/\d+\/events$/ },
  { method: "POST", path: /^pulls\/\d+\/requested_reviewers$/ },
  { method: "POST", path: /^statuses\/[0-9a-f]{7,40}$/ },
  { method: "POST", path: /^check-runs$/ },
  { method: "PATCH", path: /^check-runs\/\d+$/ },
];

const ALLOWED_HEADERS = new Set(["accept", "x-github-api-version"]);

// ─── Parsing ──────────────────────────────────────────────────────────────────

interface FlagValue {
  name: string;
  value: string;
  /** Index range `[start, end]` of the flag (and its value) in `args`. */
  start: number;
  end: number;
  /** The flag shares its token with other short flags (`-iq .x`). */
  bundled: boolean;
}

type ParsedFlags =
  | {
      ok: true;
      positionals: string[];
      values: FlagValue[];
      bools: Set<string>;
    }
  | { ok: false; reason: string };

/** Splits `args` into positionals and flags per `flags`; unknown flags fail. */
function parseFlags(args: readonly string[], flags: FlagSpec): ParsedFlags {
  const positionals: string[] = [];
  const values: FlagValue[] = [];
  const bools = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const start = i;
    const tok = args[i] as string;
    if (tok === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = eq < 0 ? tok.slice(2) : tok.slice(2, eq);
      const takesValue = flags.long.get(name);
      if (takesValue === undefined) {
        return { ok: false, reason: `unsupported flag --${name.slice(0, 40)}` };
      }
      if (!takesValue) {
        if (eq >= 0) return { ok: false, reason: `--${name} takes no value` };
        bools.add(name);
        continue;
      }
      const value = eq >= 0 ? tok.slice(eq + 1) : args[++i];
      if (value === undefined) {
        return { ok: false, reason: `--${name} needs a value` };
      }
      values.push({ name, value, start, end: i, bundled: false });
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      for (let j = 1; j < tok.length; j++) {
        const char = tok[j] as string;
        const name = flags.short.get(char);
        if (name === undefined) {
          return { ok: false, reason: `unsupported flag -${char}` };
        }
        if (!flags.long.get(name)) {
          bools.add(name);
          continue;
        }
        let value: string | undefined = tok.slice(j + 1);
        if (value.startsWith("=")) value = value.slice(1);
        else if (value === "") value = args[++i];
        if (value === undefined) {
          return { ok: false, reason: `-${char} needs a value` };
        }
        values.push({ name, value, start, end: i, bundled: j > 1 });
        break;
      }
      continue;
    }
    positionals.push(tok);
  }
  return { ok: true, positionals, values, bools };
}

const WORD = /^[a-z][a-z0-9-]{0,31}$/;
const NAME = /^[A-Za-z0-9_.-]+$/;
const REPO_ARG = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

function isName(s: string): boolean {
  return NAME.test(s) && s !== "." && s !== "..";
}

export interface GhRepoRef {
  owner: string;
  repo: string;
}

function parseRepoArg(value: string): GhRepoRef | null {
  const m = REPO_ARG.exec(value);
  if (!m || !isName(m[1] as string) || !isName(m[2] as string)) return null;
  return { owner: m[1] as string, repo: m[2] as string };
}

/** What a command acts on, for the scope check. */
export type GhTarget =
  | { kind: "repo"; owner: string; repo: string }
  | { kind: "owner"; owner: string }
  | { kind: "global" }
  | { kind: "none" }
  /** No explicit target: the repo the cwd resolves to. */
  | { kind: "cwd" };

export interface GhCommandPlan {
  /** The matched form, e.g. `pr view` or `api`. Safe to audit. */
  form: string;
  write: boolean;
  target: GhTarget;
}

export type GhCommandDecision =
  | { allowed: true; plan: GhCommandPlan }
  | { allowed: false; form: string; reason: string };

/** The audit-safe form of a command that did not parse. */
function safeForm(argv: readonly string[]): string {
  const words: string[] = [];
  for (const a of argv.slice(0, 2)) {
    if (!WORD.test(a)) break;
    words.push(a);
  }
  return words.join(" ") || "(unparsed)";
}

function deny(argv: readonly string[], reason: string): GhCommandDecision {
  return { allowed: false, form: safeForm(argv), reason };
}

function methodAllowed(
  policy: CredentialRoutePolicy,
  write: boolean,
  /** The exact REST method of an `api` call; null for a command form. */
  method: string | null,
): boolean {
  const methods = policy.methods.map((m) => m.toUpperCase());
  if (methods.includes("*")) return true;
  if (!write) return methods.includes("GET");
  if (method !== null) return methods.includes(method);
  return methods.some((m) => m !== "GET" && m !== "HEAD" && m !== "OPTIONS");
}

function ownerWide(policy: CredentialRoutePolicy, owner: string): boolean {
  const o = owner.toLowerCase();
  const wide = new Set([`/${o}/**`, `/${o}/*`, "/**", "/*/**", "/*/*"]);
  return policy.paths.some((p) => wide.has(p.toLowerCase()));
}

function globalScope(policy: CredentialRoutePolicy): boolean {
  return policy.paths.some((p) => p === "/**" || p === "/*/**");
}

/** True when `<owner>/<repo>` is within the route's repo scope. */
export function ghRepoInScope(
  policy: CredentialRoutePolicy,
  owner: string,
  repo: string,
): boolean {
  return policyAllows(
    { methods: ["*"], paths: policy.paths.map((p) => p.toLowerCase()) },
    "GET",
    `/${owner.toLowerCase()}/${repo.toLowerCase()}`,
  );
}

function targetInScope(
  policy: CredentialRoutePolicy,
  target: GhTarget,
): boolean {
  switch (target.kind) {
    case "repo":
      return ghRepoInScope(policy, target.owner, target.repo);
    case "owner":
      return ownerWide(policy, target.owner);
    case "global":
      return globalScope(policy);
    case "none":
    case "cwd":
      return true;
  }
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) < 0x20 || s.charCodeAt(i) === 0x7f) return true;
  }
  return false;
}

/**
 * Why a flag value would make the real gh read a file or evaluate an
 * expression on the broker host, where the token is in its env; null when
 * none does. `goTemplate`: the form's `--template` is gh's output template
 * (a `--json` form or `api`), not an issue/PR template name.
 */
function hostSideFlagReason(
  values: readonly FlagValue[],
  goTemplate: boolean,
): string | null {
  for (const { name, value } of values) {
    if (name === "body-file") {
      return "--body-file reads a file on the broker host; pass the text with --body";
    }
    if (name === "input") {
      return "gh api --input reads a file on the broker host; pass fields with -f/-F";
    }
    if (
      name === "field" &&
      value.slice(value.indexOf("=") + 1).startsWith("@")
    ) {
      return "gh api -F <key>=@<file> reads a file on the broker host; pass the value inline";
    }
    if (name === "jq") {
      return "--jq is applied by the gh wrapper, not the broker; use the gh wrapper or pipe --json output to jq";
    }
    if (name === "template" && goTemplate) {
      return "--template is not allowed through the broker; use --json with --jq";
    }
  }
  return null;
}

/**
 * A search qualifier that widens a `--search` beyond the `-R` repo: GitHub
 * ORs repo/org/user qualifiers with the one gh adds. Matched case-insensitively
 * at a word boundary, with or without a leading `-` or quote.
 */
const SCOPE_QUALIFIER = /(?:^|[^A-Za-z0-9_])(?:repo|org|user|owner)\s*:/i;

function parseApi(
  policy: CredentialRoutePolicy,
  argv: readonly string[],
): GhCommandDecision {
  const flags = parseFlags(argv.slice(1), API_FLAGS);
  if (!flags.ok) return deny(argv, flags.reason);
  const hostSide = hostSideFlagReason(flags.values, true);
  if (hostSide) return deny(argv, hostSide);
  if (flags.positionals.length !== 1) {
    return deny(argv, "gh api needs exactly one endpoint");
  }
  const endpoint = (flags.positionals[0] as string).replace(/^\/+/, "");
  if (
    hasControlChar(endpoint) ||
    /[\s\\#{}]/.test(endpoint) ||
    /:(owner|repo|branch)\b/.test(endpoint)
  ) {
    return deny(argv, "gh api endpoint is not allowed");
  }
  if (endpoint.includes("://") || endpoint.startsWith("/")) {
    return deny(argv, "gh api takes a relative endpoint only");
  }
  const q = endpoint.indexOf("?");
  const pathPart = q < 0 ? endpoint : endpoint.slice(0, q);
  if (pathPart.includes("%")) {
    return deny(argv, "gh api endpoint must not be percent-encoded");
  }
  const segments = pathPart.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return deny(argv, "gh api endpoint is not allowed");
  }
  const root = (segments[0] as string).toLowerCase();

  let target: GhTarget;
  let rest = "";
  if (root === "repos") {
    const owner = segments[1];
    const repo = segments[2];
    if (!owner || !repo || !isName(owner) || !isName(repo)) {
      return deny(argv, "gh api repos/ endpoint needs <owner>/<repo>");
    }
    target = { kind: "repo", owner, repo };
    rest = segments.slice(3).join("/").toLowerCase();
  } else if (root === "orgs" || root === "users") {
    const owner = segments[1];
    if (!owner || !isName(owner)) {
      return deny(argv, "gh api endpoint is not allowed");
    }
    target = { kind: "owner", owner };
  } else if (root === "search") {
    target = { kind: "global" };
  } else if (root === "rate_limit" && segments.length === 1) {
    target = { kind: "none" };
  } else {
    return deny(argv, "gh api endpoint is not allowed");
  }

  for (const { name, value } of flags.values) {
    if (name !== "header") continue;
    const headerName = value.slice(0, Math.max(0, value.indexOf(":")));
    if (!ALLOWED_HEADERS.has(headerName.trim().toLowerCase())) {
      return deny(argv, "gh api only allows the Accept header");
    }
  }
  const methods = flags.values
    .filter((v) => v.name === "method")
    .map((v) => v.value.toUpperCase());
  const hasBody = flags.values.some((v) =>
    ["field", "raw-field"].includes(v.name),
  );
  if (new Set(methods).size > 1) {
    return deny(argv, "gh api was given conflicting methods");
  }
  const method = methods[0] ?? (hasBody ? "POST" : "GET");
  const write = method !== "GET";
  if (write) {
    const ok =
      target.kind === "repo" &&
      WRITE_RULES.some((r) => r.method === method && r.path.test(rest));
    if (!ok)
      return deny(argv, `gh api ${method} is not allowed on this endpoint`);
  }
  if (!methodAllowed(policy, write, method)) {
    return deny(argv, "method not allowed by credential route policy");
  }
  if (!targetInScope(policy, target)) {
    return deny(argv, "outside this route's repo scope");
  }
  return { allowed: true, plan: { form: "api", write, target } };
}

/**
 * Whether `argv` (the arguments after `gh`) may run on a route with `policy`.
 * A plan with target `cwd` still needs the cwd's repo checked with
 * `ghRepoInScope` once resolved.
 */
export function ghCommandAllowed(
  policy: CredentialRoutePolicy,
  argv: readonly string[],
): GhCommandDecision {
  if (argv.length === 0 || argv.some((a) => typeof a !== "string")) {
    return deny([], "no command given");
  }
  const [cmd, sub] = argv as [string, string | undefined];
  if (cmd === "api") return parseApi(policy, argv);
  if (sub === undefined || !WORD.test(cmd) || !WORD.test(sub)) {
    return deny(argv, "put the subcommand first, before any flag");
  }
  const key = ALIASES[`${cmd} ${sub}`] ?? `${cmd} ${sub}`;
  const def = FORMS[key];
  if (!def) {
    return deny(argv, `gh ${cmd} ${sub} is not allowed through the broker`);
  }
  const flags = parseFlags(argv.slice(2), def.flags);
  if (!flags.ok) return deny(argv, flags.reason);
  const hostSide = hostSideFlagReason(flags.values, def.flags.long.has("json"));
  if (hostSide) return deny(argv, hostSide);
  if (
    flags.values.some(
      (v) => v.name === "search" && SCOPE_QUALIFIER.test(v.value),
    )
  ) {
    return deny(
      argv,
      "--search must not name a repo, org, user or owner; use -R <owner>/<repo>",
    );
  }

  let target: GhTarget = { kind: "cwd" };
  if (def.repoPositional) {
    if (flags.positionals.length > 1) {
      return deny(argv, "too many arguments");
    }
    const arg = flags.positionals[0];
    if (arg !== undefined) {
      const ref = parseRepoArg(arg);
      if (!ref) return deny(argv, "repository must be <owner>/<repo>");
      target = { kind: "repo", ...ref };
    }
  } else {
    for (const p of flags.positionals) {
      if (p.includes("://")) {
        return deny(
          argv,
          "URL arguments are not allowed; use -R <owner>/<repo>",
        );
      }
    }
    const repos = flags.values.filter((v) => v.name === "repo");
    const refs = repos.map((r) => parseRepoArg(r.value));
    const first = refs[0];
    if (refs.some((r) => r === null)) {
      return deny(argv, "--repo must be <owner>/<repo>");
    }
    if (first) {
      if (
        refs.some(
          (r) =>
            r?.owner.toLowerCase() !== first.owner.toLowerCase() ||
            r?.repo.toLowerCase() !== first.repo.toLowerCase(),
        )
      ) {
        return deny(argv, "conflicting --repo values");
      }
      target = { kind: "repo", ...first };
    }
  }
  if (!methodAllowed(policy, def.write, null)) {
    return deny(argv, "method not allowed by credential route policy");
  }
  if (!targetInScope(policy, target)) {
    return deny(argv, "outside this route's repo scope");
  }
  return { allowed: true, plan: { form: key, write: def.write, target } };
}

export interface GhJqSplit {
  /** argv without its `-q/--jq` flags. */
  argv: string[];
  /** The jq expression to apply on the client (the last one given); null for none. */
  jq: string | null;
}

/**
 * Takes `-q/--jq` off `argv` so the gh wrapper can apply it locally: on the
 * broker host gh's jq could read the token from the environment. Returns argv
 * unchanged (and jq null) when the command does not parse or `-q` is bundled
 * with other short flags, so the broker refuses it with its own reason.
 */
export function splitGhJqFilter(argv: readonly string[]): GhJqSplit {
  const unchanged = { argv: [...argv], jq: null };
  const [cmd, sub] = argv;
  let flagSpec: FlagSpec | undefined;
  let offset = 2;
  if (cmd === "api") {
    flagSpec = API_FLAGS;
    offset = 1;
  } else if (cmd !== undefined && sub !== undefined) {
    flagSpec = FORMS[ALIASES[`${cmd} ${sub}`] ?? `${cmd} ${sub}`]?.flags;
  }
  if (!flagSpec) return unchanged;
  const flags = parseFlags(argv.slice(offset), flagSpec);
  if (!flags.ok) return unchanged;
  const jqFlags = flags.values.filter((v) => v.name === "jq");
  if (jqFlags.length === 0 || jqFlags.some((v) => v.bundled)) return unchanged;
  const drop = new Set<number>();
  for (const v of jqFlags) {
    for (let i = v.start; i <= v.end; i++) drop.add(i + offset);
  }
  return {
    argv: argv.filter((_, i) => !drop.has(i)),
    jq: (jqFlags.at(-1) as FlagValue).value,
  };
}

// ─── Request body ─────────────────────────────────────────────────────────────

export interface GhExecRequest {
  argv: string[];
  cwd: string;
  /** The client's `SHIPWRIGHT_GH_OWNER`, used when the command names no repo. */
  owner: string | null;
}

export const GH_EXEC_MAX_BODY = 1024 * 1024;

const OWNER_HINT = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;

export function parseGhExecBody(text: string): GhExecRequest | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (
    !Array.isArray(o.argv) ||
    !o.argv.every((a) => typeof a === "string" && !a.includes("\0")) ||
    typeof o.cwd !== "string" ||
    !o.cwd.startsWith("/") ||
    o.cwd.includes("\0")
  ) {
    return null;
  }
  const owner =
    typeof o.owner === "string" && OWNER_HINT.test(o.owner) ? o.owner : null;
  return { argv: o.argv as string[], cwd: o.cwd, owner };
}

// ─── Execution ────────────────────────────────────────────────────────────────

/** The directory holding the `gh` wrapper, which the real gh must never resolve to. */
export const GH_WRAPPER_DIR = resolve(import.meta.dir, "../scripts/bin");

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** PATH with the wrapper directory (and an empty entry) removed. */
export function pathWithoutWrapper(
  pathEnv: string,
  wrapperDir: string = GH_WRAPPER_DIR,
): string {
  const wrapper = realOrSelf(wrapperDir);
  return pathEnv
    .split(delimiter)
    .filter((e) => e !== "" && realOrSelf(e) !== wrapper)
    .join(delimiter);
}

/** The first executable `gh` on `pathEnv` that is not the wrapper, or null. */
export function resolveGhBinary(
  pathEnv: string,
  wrapperDir: string = GH_WRAPPER_DIR,
): string | null {
  const wrapperGh = realOrSelf(join(wrapperDir, "gh"));
  for (const dir of pathWithoutWrapper(pathEnv, wrapperDir).split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "gh");
    try {
      if (!statSync(candidate).isFile()) continue;
    } catch {
      continue;
    }
    if (realOrSelf(candidate) !== wrapperGh) return candidate;
  }
  return null;
}

const INHERITED_ENV = [
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

/**
 * Command-line git config (highest precedence) for every git that gh runs in
 * the agent-controlled cwd: a repo-local .git/config must not run a program
 * while GH_TOKEN is in the env.
 */
export const GH_GIT_CONFIG_OVERRIDES: ReadonlyArray<readonly [string, string]> =
  [
    ["core.fsmonitor", "false"],
    ["core.hooksPath", "/dev/null"],
    ["credential.helper", ""],
    ["core.askPass", "false"],
    ["core.sshCommand", "ssh"],
    ["core.pager", "cat"],
    ["core.editor", "false"],
    ["sequence.editor", "false"],
    ["log.showSignature", "false"],
    ["protocol.ext.allow", "never"],
  ];

/**
 * The env of the real gh: the token, a wrapper-free PATH, neutral basics and
 * neutralised git config. `repo` pins gh's base repo (GH_REPO) to the one the
 * scope check resolved, so a remote changed afterwards cannot redirect it.
 */
export function buildGhEnv(
  token: string,
  parentEnv: Record<string, string | undefined>,
  host: string | null,
  repo?: GhRepoRef | null,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of INHERITED_ENV) {
    const v = parentEnv[key];
    if (v !== undefined) env[key] = v;
  }
  env.PATH = pathWithoutWrapper(parentEnv.PATH ?? "");
  env.GH_TOKEN = token;
  env.GH_PROMPT_DISABLED = "1";
  env.GH_NO_UPDATE_NOTIFIER = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ASKPASS = "false";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_COUNT = String(GH_GIT_CONFIG_OVERRIDES.length);
  GH_GIT_CONFIG_OVERRIDES.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  if (host) env.GH_HOST = host;
  if (repo) env.GH_REPO = `${repo.owner}/${repo.repo}`;
  return env;
}

/**
 * `cwd` resolved through symlinks when it is `workspaceDir` or below it; null
 * otherwise, or when no workspace is configured (fail closed).
 */
export function confineGhCwd(
  cwd: string,
  workspaceDir: string | undefined,
): string | null {
  if (!workspaceDir) return null;
  let real: string;
  let root: string;
  try {
    real = realpathSync(cwd);
    root = realpathSync(workspaceDir);
  } catch {
    return null;
  }
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return real === root || real.startsWith(prefix) ? real : null;
}

/** A GitHub Enterprise host from the route upstream; null for github.com. */
export function ghHostFromUpstream(upstream: string): string | null {
  try {
    const host = new URL(upstream).hostname.toLowerCase();
    return host === "github.com" || host === "api.github.com" ? null : host;
  } catch {
    return null;
  }
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The repo the cwd resolves to, asked of gh itself so it matches what the
 * command will target; null when it cannot be resolved.
 */
export async function resolveCwdRepo(
  ghBinary: string,
  env: Record<string, string>,
  cwd: string,
): Promise<GhRepoRef | null> {
  try {
    const proc = Bun.spawn(
      [
        ghBinary,
        "repo",
        "view",
        "--json",
        "nameWithOwner",
        "-q",
        ".nameWithOwner",
      ],
      { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    const out = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) return null;
    return parseRepoArg(out.trim());
  } catch {
    return null;
  }
}

function exitCodeOf(proc: {
  exitCode: number | null;
  signalCode: string | null;
}): number {
  if (proc.exitCode !== null) return proc.exitCode;
  const sig = proc.signalCode as keyof typeof osConstants.signals | null;
  return sig ? 128 + (osConstants.signals[sig] ?? 0) : 1;
}

export interface StreamGhOptions {
  ghBinary: string;
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  redactor: CredentialRedactor;
}

/**
 * Runs gh and returns its output as frames. Each stream is redacted on its
 * own; cancelling the stream (client gone) kills gh.
 */
export function streamGh(options: StreamGhOptions): ReadableStream<Uint8Array> {
  const proc = Bun.spawn([options.ghBinary, ...options.argv], {
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const pump = async (
        src: ReadableStream<Uint8Array>,
        stream: number,
      ): Promise<void> => {
        const reader = src.pipeThrough(options.redactor.stream()).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          for (let at = 0; at < value.length; at += GH_FRAME_MAX_PAYLOAD) {
            controller.enqueue(
              encodeGhFrame(
                stream,
                value.subarray(at, at + GH_FRAME_MAX_PAYLOAD),
              ),
            );
          }
        }
      };
      try {
        await Promise.all([
          pump(proc.stdout, GH_FRAME_STDOUT),
          pump(proc.stderr, GH_FRAME_STDERR),
        ]);
        await proc.exited;
        controller.enqueue(encodeGhExitFrame(exitCodeOf(proc)));
        controller.close();
      } catch {
        try {
          controller.error(new Error("gh stream failed"));
        } catch {
          // Already cancelled.
        }
      }
    },
    cancel() {
      proc.kill();
    },
  });
}

// ─── Request handling ─────────────────────────────────────────────────────────

export interface GhExecContext {
  route: BrokerRoute;
  req: Request;
  /** Path below the route name; only `/exec` is served. */
  path: string;
  appTokens?: Pick<AppTokenStore, "tokenFor">;
  redactor: CredentialRedactor;
  /** The real gh; resolved from PATH (minus the wrapper) when absent. */
  ghBinary?: string;
  /** Source of the env gh inherits; defaults to process.env. */
  parentEnv?: Record<string, string | undefined>;
  /**
   * The agent workspace; the request cwd must be inside it. Unset denies
   * every command (fail closed).
   */
  workspaceDir?: string;
}

export interface GhExecOutcome {
  decision: CredentialBrokerDecision;
  status: number;
  /** The matched form for the audit line; null when none matched. */
  command: string | null;
  response: Response;
}

function fail(
  decision: CredentialBrokerDecision,
  status: number,
  error: string,
  command: string | null,
): GhExecOutcome {
  return {
    decision,
    status,
    command,
    response: Response.json({ error }, { status }),
  };
}

async function readBody(req: Request): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > GH_EXEC_MAX_BODY) return null;
  const text = await req.text();
  return text.length > GH_EXEC_MAX_BODY ? null : text;
}

/** Serves `POST /<route>/exec` on a `gh` route. Never throws. */
export async function handleGhExec(ctx: GhExecContext): Promise<GhExecOutcome> {
  const { route, req, redactor } = ctx;
  if (req.method.toUpperCase() !== "POST" || ctx.path !== "/exec") {
    return fail("denied", 403, "forbidden by credential route policy", null);
  }
  let body: GhExecRequest | null = null;
  try {
    const text = await readBody(req);
    body = text === null ? null : parseGhExecBody(text);
  } catch {
    body = null;
  }
  if (!body) return fail("error", 400, "gh broker: malformed request", null);

  const decision = ghCommandAllowed(route.policy, body.argv);
  if (!decision.allowed) {
    return fail(
      "denied",
      403,
      `gh broker: denied: ${decision.reason}`,
      decision.form,
    );
  }
  const { plan } = decision;
  if (!isDirectory(body.cwd)) {
    return fail("error", 400, "gh broker: cwd is not a directory", plan.form);
  }
  const cwd = confineGhCwd(body.cwd, ctx.workspaceDir);
  if (!cwd) {
    return fail(
      "denied",
      403,
      "gh broker: denied: cwd must be inside the agent workspace",
      plan.form,
    );
  }
  const parentEnv = ctx.parentEnv ?? process.env;
  const ghBinary =
    ctx.ghBinary ?? resolveGhBinary(parentEnv.PATH ?? "") ?? null;
  if (!ghBinary)
    return fail("error", 503, "gh broker: gh is not installed", plan.form);

  const tokenFor = (owner: string | null): string | null =>
    route.credentialSource === "github-app"
      ? (ctx.appTokens?.tokenFor(owner) ?? null)
      : route.credential;
  const host = ghHostFromUpstream(route.upstream);
  const envFor = (token: string, repo: GhRepoRef | null = null) =>
    buildGhEnv(token, parentEnv, host, repo);
  let pinnedRepo: GhRepoRef | null = null;

  let owner: string | null =
    plan.target.kind === "repo" || plan.target.kind === "owner"
      ? plan.target.owner
      : body.owner;
  if (plan.target.kind === "cwd") {
    const probe = tokenFor(body.owner);
    if (!probe) {
      return fail(
        "unavailable",
        503,
        "gh broker: credential not available",
        plan.form,
      );
    }
    const repo = await resolveCwdRepo(ghBinary, envFor(probe), cwd);
    if (!repo || !ghRepoInScope(route.policy, repo.owner, repo.repo)) {
      return fail(
        "denied",
        403,
        repo
          ? "gh broker: denied: outside this route's repo scope"
          : "gh broker: denied: could not resolve the repository of this directory; pass -R <owner>/<repo>",
        plan.form,
      );
    }
    owner = repo.owner;
    pinnedRepo = repo;
  }
  const token = tokenFor(owner);
  if (!token) {
    return fail(
      "unavailable",
      503,
      "gh broker: credential not available",
      plan.form,
    );
  }
  return {
    decision: "allowed",
    status: 200,
    command: plan.form,
    response: new Response(
      streamGh({
        ghBinary,
        argv: body.argv,
        cwd,
        env: envFor(token, pinnedRepo),
        redactor,
      }),
      { headers: { "content-type": GH_FRAMES_CONTENT_TYPE } },
    ),
  };
}
