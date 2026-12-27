/**
 * agent/src/runtime/chat-poller.ts
 *
 * Chat poll loop — polls the chat service for pending user messages, runs them
 * through Claude, and posts replies back.
 *
 * Each poll tick fills a pool of reply slots (`maxConcurrentReplies`,
 * default 3):
 *  1. Claim-next path: repeatedly calls ChatServiceClient.claimNext
 *     (POST /threads/claim-next), which hands out the oldest queued user
 *     message across ALL of the agent's threads and skips threads with a reply
 *     already in flight — so a thread's queue is answered in order while other
 *     threads keep moving. Stops when the pool is full or nothing is queued.
 *  2. Fallback: against a chat service without that route (404, or a client
 *     with no claimNext), lists threads (via listThreads) and claims per thread
 *     (claimMessage), skipping threads with a local reply in flight, up to the
 *     same cap.
 *  3. Each claimed message runs through the runner in the background with
 *     `chat:<threadId>` as the session key; the reply is always posted.
 *
 * A tick never waits for the replies it started, so a long reply in thread A
 * does not hold up a message in thread B — the next tick claims it while a
 * slot is free.
 *
 * Error isolation: failures on individual threads are caught and logged; other
 * threads continue processing.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProgressPhase } from "@app-vitals/agent-lib/progress-phases";
import { formatAuthorPrefix } from "@app-vitals/agent-lib/sender-prefix";
import { wrapUntrusted } from "@app-vitals/agent-lib/untrusted-text";
import {
  type ProgressCallback,
  RunAbortedError,
  type RunResult,
} from "./agent-run/types.ts";
import { loadReplyFile } from "./chat-reply-files.ts";
import type { ChatServiceClient, Message } from "./http-chat-service-client.ts";
import { parseMarkers } from "./markers.ts";
import { safeFilename } from "./safe-filename.ts";
import {
  synthesizeSpeech,
  transcribeAudio,
  type VoiceConfig,
} from "./voice.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

type ChatRunner = (
  message: string,
  sessionKey?: string,
  onProgress?: ProgressCallback,
  signal?: AbortSignal,
) => Promise<RunResult>;

/** DI seam for STT — defaults to `transcribeAudio` from ./voice.ts. */
export type TranscribeAudioFn = typeof transcribeAudio;
/** DI seam for TTS — defaults to `synthesizeSpeech` from ./voice.ts. */
export type SynthesizeSpeechFn = typeof synthesizeSpeech;

/**
 * Audio attachment extensions recognized as voice notes. Detected by
 * filename extension (not mimetype — the chat service doesn't surface one)
 * against the same set of formats Slack's voice-note handling accepts.
 */
const AUDIO_EXTENSION_REGEX = /\.(webm|ogg|wav|m4a|mp3)$/i;

/**
 * Heartbeat cadence while a reply is in flight.
 *
 * Interval-driven, NOT progress-driven. A single long-running tool call (a
 * multi-minute `Bash`, say) emits one stream event and then nothing at all
 * until it returns, so a heartbeat tied to Claude turns goes silent during
 * exactly the long wait it exists to cover. Liveness is a property of the
 * agent process, not of the model's output cadence — so it gets its own
 * timer. 3s keeps proof of life well inside the admin UI's poll interval.
 */
const HEARTBEAT_INTERVAL_MS = 3_000;

/** Default cap on replies running at once, across all threads. */
const DEFAULT_MAX_CONCURRENT_REPLIES = 3;

interface ChatPollerOptions {
  client: ChatServiceClient;
  runner: ChatRunner;
  /** Poll interval in ms. Default: 5000 */
  intervalMs?: number;
  /** Heartbeat cadence in ms while a reply is in flight. Default: 3000 */
  heartbeatIntervalMs?: number;
  /**
   * Most replies running at once, across all threads. Each poll tick keeps
   * claiming while a slot is free. Default: 3
   */
  maxConcurrentReplies?: number;
  /**
   * Agent workspace directory. When set, attachments on claimed messages are
   * pulled into `<workspaceDir>/uploads/` so Claude can Read them.
   */
  workspaceDir?: string;
  /** Injected for tests so timer behavior is deterministic. */
  setIntervalFn?: typeof setInterval;
  /** Injected for tests so timer behavior is deterministic. */
  clearIntervalFn?: typeof clearInterval;
  /** STT: transcribes an audio attachment. Default: transcribeAudio from ./voice.ts. */
  transcribeAudioFn?: TranscribeAudioFn;
  /** TTS: synthesizes a [speak:] marker's text to audio. Default: synthesizeSpeech from ./voice.ts. */
  synthesizeSpeechFn?: SynthesizeSpeechFn;
  /** Voice provider config (Groq/whisper-svc for STT, ElevenLabs/Piper for TTS). */
  voiceConfig?: VoiceConfig;
}

interface ChatPoller {
  /** Start the poll interval. */
  start(): void;
  /**
   * Stop the poll interval. A claim round already running claims nothing
   * further; replies already started finish.
   */
  stop(): void;
  /**
   * Run a single poll iteration and wait for the replies it started.
   * Exposed for testing; the start() timer does not wait for replies.
   */
  pollOnce(): Promise<void>;
}

// ─── createChatPoller ─────────────────────────────────────────────────────────

export function createChatPoller(opts: ChatPollerOptions): ChatPoller {
  const {
    client,
    runner,
    intervalMs = 5_000,
    heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
    maxConcurrentReplies = DEFAULT_MAX_CONCURRENT_REPLIES,
    workspaceDir,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    transcribeAudioFn = transcribeAudio,
    synthesizeSpeechFn = synthesizeSpeech,
    voiceConfig = {},
  } = opts;

  let timer: ReturnType<typeof setInterval> | undefined;
  /** Guards against a slow poll overlapping the next interval tick. */
  let pollInFlight = false;
  /** Set by stop(), cleared by start(): a running claim round claims no more. */
  let stopped = false;
  const maxSlots = Math.max(1, Math.floor(maxConcurrentReplies));
  /** Replies currently running (the slot pool). */
  const slots = new Set<Promise<void>>();
  /** Running reply count per thread — the fallback path skips busy threads. */
  const busyThreads = new Map<string, number>();

  /** Start a claimed message's reply in a slot; resolves when it settles. */
  function startReply(
    threadId: string,
    kind: string | null | undefined,
    message: Message,
  ): Promise<void> {
    busyThreads.set(threadId, (busyThreads.get(threadId) ?? 0) + 1);
    const run: Promise<void> = processClaimed(threadId, kind, message)
      .catch((err) => {
        console.error(
          `[chat-poller] error processing thread ${threadId}:`,
          err instanceof Error ? err.message : String(err),
        );
      })
      .finally(() => {
        slots.delete(run);
        const left = (busyThreads.get(threadId) ?? 1) - 1;
        if (left > 0) busyThreads.set(threadId, left);
        else busyThreads.delete(threadId);
      });
    slots.add(run);
    return run;
  }

  async function processClaimed(
    threadId: string,
    kind: string | null | undefined,
    message: Message,
  ): Promise<void> {
    const sessionKey = `chat:${threadId}`;

    // Pull an attachment into the workspace so Claude can Read it.
    // A message in an agent-to-agent "ask" thread comes from a peer agent, not
    // a person: label it as untrusted information. Threads without a kind
    // (older chat service) are treated as before.
    const isAsk = kind === "ask";
    const label = (text: string) =>
      isAsk ? wrapUntrusted("peer-agent-ask", text) : text;
    const labelledBody = label(message.body);
    let runnerMessage = labelledBody;
    if (message.attachmentFilename && workspaceDir) {
      try {
        const bytes = await client.getAttachment(threadId, message.id);
        if (bytes) {
          const safeName = safeFilename(message.attachmentFilename);
          const uploadsDir = join(workspaceDir, "uploads");
          await mkdir(uploadsDir, { recursive: true });
          const filePath = join(uploadsDir, `${message.id}-${safeName}`);
          await writeFile(filePath, bytes);

          // Voice note: transcribe and replace the runner message entirely
          // (same convention Slack's buildPromptWithFiles uses — the
          // transcript stands in for the message body, it isn't appended to
          // it). Any failure (no fn injected, non-audio extension, a thrown
          // transcribeAudioFn, or a null/blank transcript) falls through to
          // the generic attached-file note below.
          let transcript: string | null = null;
          if (transcribeAudioFn && AUDIO_EXTENSION_REGEX.test(safeName)) {
            try {
              transcript = await transcribeAudioFn(filePath, voiceConfig);
            } catch (err) {
              console.error(
                `[chat-poller] transcription failed for thread ${threadId} message ${message.id}:`,
                err instanceof Error ? err.message : String(err),
              );
              transcript = null;
            }
          }

          runnerMessage =
            transcript && transcript.trim().length > 0
              ? `[voice transcript: ${label(transcript.trim())}]`
              : `${labelledBody}\n\n[Attached file: ${safeName} saved at ${filePath}]`;
        }
      } catch (err) {
        console.error(
          `[chat-poller] failed to pull attachment for thread ${threadId} message ${message.id}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    // Bidirectional heartbeat: the same 3s tick that proves liveness also
    // learns whether a cancel was requested (via cancelRequestedAt on the
    // returned message) and, if so, aborts the in-flight run. This keeps the
    // architecture pull-only — no second polling loop, no inbound HTTP surface
    // on the agent. Failures are swallowed — a missed heartbeat must never
    // abort the reply itself.
    const abortController = new AbortController();
    let cancelRequested = false;
    // Latest progress phase reported by the runner, sent with every beat so
    // the chat UI can show what the run is doing. "starting" until the first
    // progress event; a usage-only event keeps the previous phase.
    let phase: ProgressPhase = "starting";
    const onProgress: ProgressCallback = (_usage, next) => {
      if (next) phase = next;
    };
    const sendHeartbeat = () => {
      client
        .heartbeat(threadId, message.id, phase)
        .then((result) => {
          if (result?.cancelRequested && !abortController.signal.aborted) {
            cancelRequested = true;
            abortController.abort();
          }
        })
        .catch((err) => {
          console.error(
            `[chat-poller] heartbeat failed for thread ${threadId} message ${message.id}:`,
            err instanceof Error ? err.message : String(err),
          );
        });
    };

    // Tell the agent who is speaking, exactly as a Slack prompt does, from
    // the stored author. No author (older messages, agent-token writes) means
    // the bare body as before. Ask threads come from a peer agent, not a
    // person: they keep the untrusted wrapping and get no person prefix. A
    // body that begins with a plugin command keeps the command intact after
    // the prefix, so each runtime still runs it (Codex rewrites the word-start
    // `/plugin:skill` to `$plugin:skill`, Claude invokes the named skill).
    if (!isAsk) {
      runnerMessage = `${formatAuthorPrefix(message.authorName, message.authorEmail)}${runnerMessage}`;
    }

    let runResult: Awaited<ReturnType<ChatRunner>> | undefined;
    let errorKind: string | undefined;
    const heartbeatTimer = setIntervalFn(sendHeartbeat, heartbeatIntervalMs);
    try {
      runResult = await runner(
        runnerMessage,
        sessionKey,
        onProgress,
        abortController.signal,
      );
    } catch (err) {
      // The runner failed. The message must NOT be left claimed forever with
      // no reaper — always fall through to replyToMessage below with an
      // errorKind. A cancel is a deliberate user action, not a stall.
      const name = err instanceof Error ? err.name : "";
      errorKind =
        cancelRequested ||
        err instanceof RunAbortedError ||
        name === "ClaudeAbortedError"
          ? "cancelled"
          : "stalled";
      console.error(
        `[chat-poller] runner failed for thread ${threadId} (${errorKind}):`,
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      clearIntervalFn(heartbeatTimer);
    }

    // Derive the reply body + errorKind. The poller ALWAYS replies — a
    // streamIncomplete run has an empty result string, so posting it verbatim
    // would be an EMPTY reply; a thrown runner would otherwise leave the
    // message claimed forever. Every branch produces a non-empty body.
    const {
      body,
      tokens,
      costUsd,
      errorKind: finalErrorKind,
    } = deriveReply(runResult, errorKind);

    // TTS: extract a [speak:] marker (if any) and synthesize it to audio.
    // The marker is stripped from the posted body whenever one is found,
    // regardless of whether synthesis itself succeeds — only the attachment
    // is conditional on success (AC2 stripping + AC4 graceful degradation).
    // A marker-only reply that produced no audio falls back to posting the
    // spoken text, so the user never gets an empty bubble (see below).
    let replyBody = body;
    let attachmentFilename: string | undefined;
    let attachmentSize: number | undefined;
    let attachmentBytes: Uint8Array | undefined;

    const { cleaned, markers } = parseMarkers(body);
    let speakText: string | undefined;
    for (const marker of markers) {
      if (marker.type === "speak") {
        speakText = marker.text;
        break;
      }
    }

    if (speakText !== undefined) {
      replyBody = cleaned;
      if (synthesizeSpeechFn) {
        try {
          const audioPath = await synthesizeSpeechFn(speakText, voiceConfig);
          if (audioPath) {
            const audioBytes = await readFile(audioPath);
            attachmentBytes = new Uint8Array(audioBytes);
            attachmentFilename = audioPath.split("/").pop() ?? "response.mp3";
            attachmentSize = attachmentBytes.length;
          }
        } catch (err) {
          console.error(
            `[chat-poller] speech synthesis failed for thread ${threadId} message ${message.id}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      // Text fallback: a marker-only reply (`[speak:...]` and nothing else)
      // strips down to an empty body, so if no audio was produced the user
      // would get a blank bubble. Post the spoken text instead — the same
      // contract as slack.ts's postSpeakTextFallback. When `cleaned` still has
      // text, that text IS the graceful degradation; leave it alone.
      if (attachmentBytes === undefined && replyBody.trim().length === 0) {
        console.warn(
          `[chat-poller] no audio for [speak:] marker on thread ${threadId} message ${message.id} — falling back to speak text`,
        );
        replyBody = speakText;
      }
    }

    // [upload:<path>] markers: attach the first qualifying workspace file
    // (when no speech audio already holds the single attachment slot) and
    // list the remaining files by name. Files outside the workspace or over
    // the size limit attach nothing; the text still posts.
    const uploadPaths = markers.flatMap((m) =>
      m.type === "upload" ? [m.path] : [],
    );
    if (uploadPaths.length > 0 && workspaceDir) {
      if (speakText === undefined) replyBody = cleaned;
      const loaded = [];
      for (const path of uploadPaths) {
        const file = await loadReplyFile(workspaceDir, path);
        if (file) loaded.push(file);
      }
      let rest = loaded;
      if (attachmentBytes === undefined && loaded[0]) {
        attachmentBytes = loaded[0].bytes;
        attachmentFilename = loaded[0].filename;
        attachmentSize = loaded[0].bytes.length;
        rest = loaded.slice(1);
      }
      if (rest.length > 0) {
        const names = rest.map((f) => f.filename).join(", ");
        replyBody = `${replyBody}\n\nAlso in the workspace: ${names}`.trim();
      }
    }

    // Never post an empty bubble: a marker-only reply with nothing attached.
    if (replyBody.trim().length === 0 && attachmentBytes === undefined) {
      replyBody = body;
    }

    try {
      await client.replyToMessage(threadId, message.id, {
        body: replyBody,
        tokens,
        costUsd,
        errorKind: finalErrorKind,
        attachmentFilename,
        attachmentSize,
        attachmentBytes,
      });
    } catch (err) {
      console.error(
        `[chat-poller] replyToMessage failed for thread ${threadId} message ${message.id}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Claim-next path: claim across all threads until the pool is full or
   * nothing is queued. Returns false when the chat service (or client) has no
   * claimNext, so the caller falls back to the per-thread path.
   */
  async function claimNextRound(started: Promise<void>[]): Promise<boolean> {
    if (!client.claimNext) return false;
    while (!stopped && slots.size < maxSlots) {
      let result: Awaited<ReturnType<NonNullable<typeof client.claimNext>>>;
      try {
        result = await client.claimNext();
      } catch (err) {
        console.error(
          "[chat-poller] claimNext failed:",
          err instanceof Error ? err.message : String(err),
        );
        return true;
      }
      if (result.status === "unsupported") return false;
      if (result.status === "empty") return true;
      started.push(
        startReply(result.thread.id, result.thread.kind, result.message),
      );
    }
    return true;
  }

  /**
   * Per-thread fallback for a chat service without POST /threads/claim-next:
   * list threads and claim one message per idle thread, up to the free slots.
   */
  async function perThreadRound(started: Promise<void>[]): Promise<void> {
    let listResult: Awaited<ReturnType<typeof client.listThreads>>;
    try {
      listResult = await client.listThreads({});
    } catch (err) {
      console.error(
        "[chat-poller] listThreads failed:",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    // A thread with a reply still running here is skipped, so its queue is
    // answered in order and never concurrently.
    const candidates = listResult.threads.filter((t) => !busyThreads.has(t.id));
    let next = 0;
    while (!stopped && next < candidates.length && slots.size < maxSlots) {
      const batch = candidates.slice(next, next + (maxSlots - slots.size));
      next += batch.length;
      // Claim the batch concurrently — errors on one thread must not block
      // the others.
      const claims = await Promise.all(
        batch.map((thread) =>
          client.claimMessage(thread.id).then(
            (message) => ({ thread, message }),
            (err) => {
              console.error(
                `[chat-poller] error processing thread ${thread.id}:`,
                err instanceof Error ? err.message : String(err),
              );
              return { thread, message: null };
            },
          ),
        ),
      );
      for (const { thread, message } of claims) {
        if (message) started.push(startReply(thread.id, thread.kind, message));
      }
    }
  }

  /** One poll tick: fill free slots. Returns the replies it started. */
  async function claimRound(): Promise<Promise<void>[]> {
    const started: Promise<void>[] = [];
    if (slots.size >= maxSlots) return started;
    // Only await claimNext when the client has it, so a client without it
    // reaches listThreads in the same tick (no extra microtask hop).
    const handled = client.claimNext ? await claimNextRound(started) : false;
    if (!handled) await perThreadRound(started);
    return started;
  }

  async function pollOnce(): Promise<void> {
    const started = await claimRound();
    await Promise.all(started);
  }

  return {
    start() {
      stopped = false;
      if (timer) return; // already running
      // Skip a tick when the previous claim round is still running, so slow
      // claims never stack. A tick does NOT wait for the replies it started —
      // they run in the slot pool, and the next tick claims into free slots.
      timer = setIntervalFn(() => {
        if (pollInFlight) return;
        pollInFlight = true;
        void claimRound()
          .catch((err) => {
            console.error(
              "[chat-poller] poll failed:",
              err instanceof Error ? err.message : String(err),
            );
          })
          .finally(() => {
            pollInFlight = false;
          });
      }, intervalMs);
    },
    stop() {
      stopped = true;
      if (timer) {
        clearIntervalFn(timer);
        timer = undefined;
      }
    },
    pollOnce,
  };
}

interface DerivedReply {
  body: string;
  tokens?: unknown;
  costUsd?: number;
  errorKind?: string;
}

/**
 * Turn a run outcome into a reply that is never empty. `errorKind` is the
 * failure-mode already inferred by the caller (`cancelled`/`stalled` for a
 * thrown runner, or undefined for a completed run). Rules:
 *  - cancelled: fixed body, keep errorKind.
 *  - runner threw (no runResult): keep errorKind, synthesize a body.
 *  - streamIncomplete or empty result on a clean finish: errorKind=incomplete
 *    with a non-empty fallback body (never post an empty bubble).
 *  - otherwise: the real reply body + usage.
 */
export function deriveReply(
  runResult: RunResult | undefined,
  errorKind: string | undefined,
): DerivedReply {
  if (errorKind === "cancelled") return { body: "Cancelled.", errorKind };

  if (!runResult) {
    // Runner threw — errorKind is "stalled" (cancelled handled above).
    return { body: "The run failed unexpectedly.", errorKind };
  }

  const { usage: tokens, totalCostUsd: costUsd } = runResult;

  if (runResult.streamIncomplete) {
    return {
      body: runResult.result || "The reply was cut off before it finished.",
      tokens,
      costUsd,
      errorKind: "incomplete",
    };
  }

  if (runResult.result.trim().length > 0) {
    return { body: runResult.result, tokens, costUsd, errorKind };
  }

  // Clean finish but empty body — treat as incomplete rather than an empty bubble.
  return {
    body: "The reply was empty.",
    tokens,
    costUsd,
    errorKind: "incomplete",
  };
}
