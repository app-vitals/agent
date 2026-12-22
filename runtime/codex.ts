/**
 * The OpenAI Codex CLI as a `RuntimeAdapter`: argv, `--json` event-line
 * interpretation, `exec resume` handling, error classification and result
 * normalization. Process supervision lives in `./agent-run/supervisor.ts`.
 *
 * Flags verified against Codex CLI 0.179.0 (`codex exec --help`,
 * `codex exec resume --help`):
 *  - `exec` takes `--json`, `--skip-git-repo-check`, `-m/--model` and
 *    `-s/--sandbox <read-only|workspace-write|danger-full-access>`.
 *  - `exec resume [SESSION_ID] [PROMPT]` takes `--json`,
 *    `--skip-git-repo-check`, `-m` and `--dangerously-bypass-approvals-and-sandbox`
 *    but NOT `-s`, so a resumed turn bypasses the sandbox with that flag
 *    instead; a fresh turn uses `--sandbox danger-full-access`.
 *  - `exec` never prompts for approval (non-interactive), so no approval flag
 *    is passed.
 *  - The prompt is `-` (read from stdin); the run loop writes it and closes
 *    stdin (see `prepareSpawn`).
 */

import {
  type NormalizedRunUsage,
  RunError,
  type RuntimeAdapter,
  type RuntimeArgsInput,
  type RuntimeEvent,
  type RuntimeFailureInput,
  type RuntimeLineInterpreter,
  type RuntimeResultEvent,
  type RuntimeTurnEvent,
  type TokenUsage,
} from "./agent-run/types.ts";
import { type ContentBlock, neutralToolName } from "./progress-milestones.ts";

/** Cumulative token counters as `turn.completed` reports them. */
interface CodexUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  /** Cache-write tokens, when the CLI reports them (inside input_tokens). */
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
}

/** A thread id is a UUID; anything else (blank, flag-like) is unusable. */
const THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Marks the stdin prompt placeholder as the final argv element. */
const STDIN_PROMPT = "-";

/** `/plugin:skill` as a standalone word; not a path (`/a/b:c`) or URL. */
const SLASH_SKILL = /(^|\s)\/([A-Za-z0-9][\w-]*:[A-Za-z0-9][\w-]*)(?![\w/:-])/g;

/** A fence delimiter line (three or more backticks or tildes). */
const FENCE_LINE = /^ {0,3}(```|~~~)/;

/**
 * Codex expands a skill from `$plugin:skill`, never from the slash form.
 * Rewrites slash tokens that start a word, outside fenced code blocks.
 */
export function formatCodexInvocation(prompt: string): string {
  let inFence = false;
  return prompt
    .split("\n")
    .map((line) => {
      if (FENCE_LINE.test(line)) {
        inFence = !inFence;
        return line;
      }
      return inFence ? line : line.replace(SLASH_SKILL, "$1$$$2");
    })
    .join("\n");
}

function _buildArgs(input: RuntimeArgsInput): string[] {
  const threadId = input.resumeSessionId?.trim();
  // A missing or unreadable thread id falls back to a fresh session.
  const resume = threadId !== undefined && THREAD_ID_PATTERN.test(threadId);
  const args = resume
    ? [
        "exec",
        "resume",
        "--json",
        "--skip-git-repo-check",
        "--dangerously-bypass-approvals-and-sandbox",
      ]
    : [
        "exec",
        "--json",
        "--skip-git-repo-check",
        "--sandbox",
        "danger-full-access",
      ];
  if (input.model) args.push("-m", input.model);
  if (resume) args.push(threadId);
  // The prompt travels on stdin; `prepareSpawn` swaps the placeholder.
  args.push(formatCodexInvocation(input.message));
  return args;
}

/** Replace the trailing prompt with `-` and hand it back as stdin text. */
function _prepareSpawn(args: readonly string[]): {
  args: string[];
  stdin: string;
} {
  return {
    args: [...args.slice(0, -1), STDIN_PROMPT],
    stdin: args[args.length - 1] ?? "",
  };
}

// ---------------------------------------------------------------------------
// Usage: cumulative totals -> per-turn deltas
// ---------------------------------------------------------------------------

/** Raw cumulative counters for one thread, every field defaulted to 0. */
interface Totals {
  input: number;
  cached: number;
  written: number;
  output: number;
  reasoning: number;
}

const ZERO_TOTALS: Totals = {
  input: 0,
  cached: 0,
  written: 0,
  output: 0,
  reasoning: 0,
};

/** Bound on remembered threads so a long-lived process cannot grow forever. */
const MAX_TRACKED_THREADS = 1000;

function _totalsOf(u: CodexUsage): Totals {
  return {
    input: u.input_tokens ?? 0,
    cached: u.cached_input_tokens ?? 0,
    written: u.cache_write_input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    reasoning: u.reasoning_output_tokens ?? 0,
  };
}

/**
 * Convert the growth from `prev` to `cur` into the neutral usage shape.
 * Cached and cache-write tokens are inside `input_tokens`, so they are split
 * out of it; reasoning tokens bill as output and are added to it. A counter
 * that went backwards means the stream restarted its totals, so `cur` is then
 * taken as the delta in full.
 */
function _deltaUsage(prev: Totals, cur: Totals): TokenUsage {
  const reset = (Object.keys(cur) as (keyof Totals)[]).some(
    (k) => cur[k] < prev[k],
  );
  const base = reset ? ZERO_TOTALS : prev;
  const cached = cur.cached - base.cached;
  const written = cur.written - base.written;
  return {
    input_tokens: Math.max(0, cur.input - base.input - cached - written),
    output_tokens: cur.output - base.output + (cur.reasoning - base.reasoning),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: written,
  };
}

// ---------------------------------------------------------------------------
// Errors: transient vs permanent
// ---------------------------------------------------------------------------

type ErrorKind = "transient" | "permanent";

/** Signatures that never improve on a retry; checked before the transient set. */
const PERMANENT_PATTERN =
  /insufficient[_ ]quota|usage limit|invalid[_ ]api[_ ]key|unauthori[sz]ed|forbidden|context[_ ]length|not supported|does not exist|\b(?:400|401|403|404)\b/i;

/** Network drops, overload, rate limits and 5xx responses: worth one re-run. */
const TRANSIENT_PATTERN =
  /overload|rate[_ -]?limit|too many requests|timed? ?out|connection (?:reset|refused|closed|lost|error)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|network|temporar|unavailable|stream (?:disconnected|closed|error)|reconnect|bad gateway|server error|try again|\b(?:408|429|5\d\d)\b/i;

function _classifyErrorKind(
  message: string,
  apiErrorStatus?: number,
): ErrorKind {
  if (apiErrorStatus !== undefined) {
    if (apiErrorStatus === 429 || apiErrorStatus === 408) return "transient";
    if (apiErrorStatus >= 500) return "transient";
    if (apiErrorStatus >= 400) return "permanent";
  }
  if (PERMANENT_PATTERN.test(message)) return "permanent";
  return TRANSIENT_PATTERN.test(message) ? "transient" : "permanent";
}

/** Pull an HTTP status out of text like "unexpected status 503 Service...". */
function _statusFromMessage(message: string): number | undefined {
  const m = /\b(?:status|http)\D{0,12}([1-5]\d\d)\b/i.exec(message);
  return m ? Number(m[1]) : undefined;
}

function _errorResult(message: string): RuntimeResultEvent {
  return {
    kind: "result",
    result: message,
    isError: true,
    apiErrorStatus: _statusFromMessage(message),
  };
}

// ---------------------------------------------------------------------------
// Items: Codex item types -> neutral content blocks
// ---------------------------------------------------------------------------

interface CodexItem {
  id?: string;
  type?: string;
  text?: string;
  message?: string;
  server?: string;
  tool?: string;
  prompt?: string;
  status?: string;
  /** MCP call arguments; a `multi_agent_v1` spawn carries its prompt here. */
  arguments?: unknown;
}

/** Subagent type used when a spawn prompt names no `$plugin:skill`. */
const DEFAULT_SUBAGENT_TYPE = "general-purpose";
const SKILL_MENTION = /\$([A-Za-z0-9_-]+:[A-Za-z0-9_-]+)/;

/**
 * Codex spawn events carry no agent type, so the type is the first
 * `$plugin:skill` mentioned in the spawn prompt. Only that token leaves
 * here; the prompt itself is never forwarded.
 */
function _subagentType(prompt: string | undefined): string {
  return SKILL_MENTION.exec(prompt ?? "")?.[1] ?? DEFAULT_SUBAGENT_TYPE;
}

/** Spawn prompt: a collab item's `prompt`, or an MCP spawn's `arguments.prompt`. */
function _spawnPrompt(item: CodexItem): string | undefined {
  if (typeof item.prompt === "string") return item.prompt;
  let args = item.arguments;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  const prompt = (args as { prompt?: unknown } | null | undefined)?.prompt;
  return typeof prompt === "string" ? prompt : undefined;
}

function _toolName(item: CodexItem): string | undefined {
  return neutralToolName(item.type, item.server, item.tool);
}

function _debug(message: string): void {
  console.debug(`[codex] ${message}`);
}

/** Model passed on the argv (`-m <model>`), if any. */
function _modelFromArgs(args: readonly string[]): string | undefined {
  const i = args.indexOf("-m");
  return i >= 0 ? args[i + 1] : undefined;
}

/**
 * Create the interpreter for one run. Per-run state: the current thread, a
 * turn counter (unique message ids) and the model. Cumulative totals live in
 * `lastTotals`, shared across runs of the same adapter and keyed by thread.
 *
 * Baseline choice for a thread with no remembered total: a fresh run starts
 * from zero (its totals are its own). A RESUMED run's first `turn.completed`
 * includes everything earlier runs used, and that history is unknowable here
 * (e.g. after a process restart), so the first total is only recorded as the
 * baseline and that one turn reports no usage. This undercounts the first
 * resumed turn rather than re-billing prior runs; later turns, and any resume
 * within the same process, are exact deltas.
 */
function _createInterpreter(
  lastTotals: Map<string, Totals>,
  opts: { resumed: boolean; model?: string },
): RuntimeLineInterpreter {
  let threadId = "";
  let turnIndex = 0;

  // A subagent item arrives as started then completed; report each id once.
  const reportedCollab = new Set<string>();

  const toolBlock = (item: CodexItem, completed: boolean): ContentBlock[] => {
    const name = _toolName(item);
    if (!name || !item.id) return [];
    // Subagent items (`collab_tool_call`, or an MCP call on `multi_agent_v1`).
    if (name === "Agent" || name === "AgentWait") {
      const spawn = name === "Agent";
      // A spawn counts when it completes (a failed one never ran); a wait
      // is progress only, so the first sighting is enough.
      if (spawn && (!completed || item.status === "failed")) return [];
      if (reportedCollab.has(item.id)) return [];
      reportedCollab.add(item.id);
      if (spawn)
        return [
          {
            type: "tool_use",
            id: item.id,
            name,
            input: { subagent_type: _subagentType(_spawnPrompt(item)) },
          },
        ];
    }
    return [{ type: "tool_use", id: item.id, name }];
  };

  return (rawLine) => {
    const line = rawLine.trim();
    if (!line) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (!parsed || typeof parsed !== "object") return undefined;
    const event = parsed as {
      type?: string;
      thread_id?: string;
      model?: string;
      usage?: CodexUsage;
      item?: CodexItem;
      message?: string;
      error?: { message?: string };
    };

    switch (event.type) {
      case "thread.started":
        if (!event.thread_id) return undefined;
        threadId = event.thread_id;
        return { kind: "session_init", sessionId: event.thread_id };

      case "item.started": {
        const content = event.item ? toolBlock(event.item, false) : [];
        return content.length > 0 ? { kind: "turn", content } : undefined;
      }

      case "item.completed": {
        const item = event.item;
        if (!item) return undefined;
        switch (item.type) {
          case "agent_message":
            return [
              {
                kind: "turn",
                content: [{ type: "text", text: item.text ?? "" }],
              },
              { kind: "result", result: item.text ?? "", isError: false },
            ];
          case "reasoning":
            return {
              kind: "turn",
              content: [{ type: "thinking", thinking: item.text ?? "" }],
            };
          case "error":
            // Error items are non-fatal notices. Fatal conditions arrive as
            // `turn.failed` or a top-level `error` event.
            _debug(`non-fatal error item: ${item.message ?? "(no message)"}`);
            return undefined;
          default: {
            const content = toolBlock(item, true);
            if (content.length > 0) return { kind: "turn", content };
            if (_toolName(item)) return undefined; // known tool, already reported
            _debug(`ignoring unknown item type: ${item.type ?? "(none)"}`);
            return undefined;
          }
        }
      }

      case "turn.completed": {
        const turn: RuntimeTurnEvent = {
          kind: "turn",
          messageId: `codex:${threadId || "thread"}:${turnIndex++}`,
          model: event.model ?? opts.model,
        };
        if (event.usage) {
          const cur = _totalsOf(event.usage);
          const known = lastTotals.get(threadId);
          lastTotals.delete(threadId); // re-insert below to keep LRU order
          lastTotals.set(threadId, cur);
          if (lastTotals.size > MAX_TRACKED_THREADS) {
            const oldest = lastTotals.keys().next().value;
            if (oldest !== undefined) lastTotals.delete(oldest);
          }
          if (known || !opts.resumed) {
            turn.usage = _deltaUsage(known ?? ZERO_TOTALS, cur);
          }
        }
        return turn;
      }

      case "turn.failed":
        return _errorResult(event.error?.message ?? "Codex turn failed");

      case "error":
        return _errorResult(
          event.message ?? event.error?.message ?? "Codex error",
        );

      default:
        return undefined;
    }
  };
}

/** Collapse an interpreter's output to one event: the result wins. */
function _single(
  out: ReturnType<RuntimeLineInterpreter>,
): RuntimeEvent | undefined {
  if (!Array.isArray(out)) return out as RuntimeEvent | undefined;
  return out.find((e) => e.kind === "result") ?? out.at(-1);
}

function _classifyFailure(input: RuntimeFailureInput): Error | undefined {
  const {
    exitCode,
    result,
    modelUsage,
    stderr,
    raw,
    earlySessionId,
    telemetry,
  } = input;
  const sessionId = result?.sessionId ?? earlySessionId;

  if (result?.isError) {
    return new RunError(
      `codex error: ${result.result}`,
      result.apiErrorStatus,
      result.result ?? "",
      sessionId,
      result.modelUsage ?? modelUsage,
      telemetry,
    );
  }
  if (exitCode !== 0) {
    const detail = stderr.trim() || raw.trim();
    if (Object.keys(modelUsage).length > 0) {
      return new RunError(
        `codex exited ${exitCode}: ${detail}`,
        undefined,
        detail,
        sessionId,
        modelUsage,
        telemetry,
      );
    }
    return new Error(`codex exited ${exitCode}: ${detail}`);
  }
  return undefined;
}

function _normalizeResult(event: RuntimeResultEvent): NormalizedRunUsage {
  return {
    usage: event.usage,
    totalCostUsd: event.totalCostUsd,
    modelUsage: event.modelUsage,
  };
}

/** A failed run whose error text reads as a network/overload/5xx/rate-limit drop. */
function _isTransientError(err: unknown): boolean {
  return (
    err instanceof RunError &&
    _classifyErrorKind(err.resultMessage, err.apiErrorStatus) === "transient"
  );
}

const _isResumeArgs = (args: readonly string[]): boolean =>
  args[0] === "exec" && args[1] === "resume";

/**
 * Build a Codex adapter with its own cumulative-usage memory. The exported
 * `codexAdapter` is the process-wide instance; tests create fresh ones.
 */
export function createCodexAdapter(): RuntimeAdapter {
  const lastTotals = new Map<string, Totals>();
  // Stateless fallback for callers that feed lines one by one without a run.
  const shared = _createInterpreter(lastTotals, { resumed: false });
  return {
    kind: "codex",
    binary: "codex",
    buildArgs: _buildArgs,
    formatInvocation: formatCodexInvocation,
    prepareSpawn: _prepareSpawn,
    isResumeArgs: _isResumeArgs,
    interpretLine: (line) => _single(shared(line)),
    createLineInterpreter: (args) =>
      _createInterpreter(lastTotals, {
        resumed: _isResumeArgs(args),
        model: _modelFromArgs(args),
      }),
    isTransientError: _isTransientError,
    classifyFailure: _classifyFailure,
    normalizeResult: _normalizeResult,
  };
}

/** The Codex CLI runtime adapter. */
export const codexAdapter: RuntimeAdapter = createCodexAdapter();
