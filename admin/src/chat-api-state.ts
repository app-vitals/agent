/**
 * admin/src/chat-api-state.ts
 *
 * Pure helpers of the admin chat API (chat-api.ts): the one message state
 * model, reply lookup, the API projection of a message (reply markers
 * stripped with the console's parser) and the console link.
 *
 * Message state, defined once here for every user message:
 *   queued      not yet claimed by the agent
 *   working     claimed and not answered; carries the reported phase and the
 *               seconds since the last heartbeat (or since the claim)
 *   replied     answered; carries the reply's id
 *   cancelled   answered with errorKind "cancelled"
 *   stalled     answered with errorKind "stalled" (the chat service reaper)
 *   incomplete  answered with any other errorKind (incomplete, timeout, ...)
 * A thread's state is the state of its newest user message.
 */

import { parseChatMarkers } from "./chat-markers.ts";
import type { ChatMessage } from "./http-chat-client.ts";

export type ChatMessageStateKind =
  | "queued"
  | "working"
  | "replied"
  | "cancelled"
  | "stalled"
  | "incomplete";

export interface ChatMessageState {
  state: ChatMessageStateKind;
  /** working: the agent's reported progress phase (null before the first). */
  phase?: string | null;
  /** working: whole seconds since the last heartbeat, or since the claim. */
  secondsSinceHeartbeat?: number | null;
  /** working: a cancel was requested and the agent has not stopped yet. */
  cancelRequested?: boolean;
  /** Answered states: id of the reply message (null when it is gone). */
  replyId?: string | null;
  /** incomplete: the reply's errorKind. */
  errorKind?: string;
}

export interface DeriveMessageStateOptions {
  message: ChatMessage;
  /** The reply to `message`, when one is known. */
  reply: ChatMessage | null;
  now: Date;
}

function isClaimed(m: ChatMessage): boolean {
  return m.claimed === true || (m.claimedBy ?? null) !== null;
}

/** The state of one user message (see the module header). */
export function deriveMessageState(
  opts: DeriveMessageStateOptions,
): ChatMessageState {
  const { message, reply, now } = opts;
  if (reply || message.repliedAt) {
    const replyId = reply?.id ?? null;
    const kind = reply?.errorKind ?? null;
    if (kind === "cancelled") return { state: "cancelled", replyId };
    if (kind === "stalled") return { state: "stalled", replyId };
    if (kind) return { state: "incomplete", replyId, errorKind: kind };
    return { state: "replied", replyId };
  }
  if (isClaimed(message)) {
    const since = message.heartbeatAt ?? message.claimedAt ?? null;
    const sinceMs = since ? Date.parse(since) : Number.NaN;
    return {
      state: "working",
      phase: message.progressPhase ?? null,
      secondsSinceHeartbeat: Number.isNaN(sinceMs)
        ? null
        : Math.max(0, Math.floor((now.getTime() - sinceMs) / 1000)),
      cancelRequested: Boolean(message.cancelRequestedAt),
    };
  }
  return { state: "queued" };
}

function byCreatedAt(a: ChatMessage, b: ChatMessage): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || 0;
}

/**
 * The reply to `user` among `messages` (any order): the assistant message
 * whose inReplyToMessageId names it, else, for replies that predate that
 * link, the first unlinked assistant message after it. Null when none.
 */
export function findReply(
  messages: readonly ChatMessage[],
  user: ChatMessage,
): ChatMessage | null {
  const linked = messages.find(
    (m) => m.role === "assistant" && m.inReplyToMessageId === user.id,
  );
  if (linked) return linked;
  if (!user.repliedAt) return null;
  const at = Date.parse(user.createdAt);
  return (
    [...messages]
      .sort(byCreatedAt)
      .find(
        (m) =>
          m.role === "assistant" &&
          !m.inReplyToMessageId &&
          Date.parse(m.createdAt) >= at &&
          m.id !== user.id,
      ) ?? null
  );
}

/** The newest user message among `messages` (any order), or null. */
export function newestUserMessage(
  messages: readonly ChatMessage[],
): ChatMessage | null {
  const users = messages.filter((m) => m.role === "user").sort(byCreatedAt);
  return users[users.length - 1] ?? null;
}

export interface ChatApiAttachment {
  filename: string;
  size: number | null;
}

/** One message as the chat API returns it. */
export interface ChatApiMessage {
  id: string;
  threadId: string;
  role: string;
  createdAt: string;
  authorEmail: string | null;
  authorName: string | null;
  origin: string | null;
  /** Message text; reply markers are removed from assistant messages. */
  text: string;
  /** Assistant messages: names of the files the reply says it uploaded. */
  uploadedFiles: string[];
  /** Assistant messages: plan links the reply carried. */
  planUrls: string[];
  attachment: ChatApiAttachment | null;
  /** Assistant messages: id of the user message answered. */
  inReplyToMessageId: string | null;
  errorKind: string | null;
  /** User messages only. */
  state?: ChatMessageState;
}

export interface ToChatApiMessageOptions {
  message: ChatMessage;
  /** Messages to look the reply up in (user messages only). */
  context: readonly ChatMessage[];
  now: Date;
}

function fileName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Project a chat-service message onto the chat API shape. */
export function toChatApiMessage(
  opts: ToChatApiMessageOptions,
): ChatApiMessage {
  const m = opts.message;
  const assistant = m.role === "assistant";
  const parsed = assistant ? parseChatMarkers(m.body) : null;
  const out: ChatApiMessage = {
    id: m.id,
    threadId: m.threadId,
    role: m.role,
    createdAt: m.createdAt,
    authorEmail: m.authorEmail ?? null,
    authorName: m.authorName ?? null,
    origin: m.origin ?? null,
    text: parsed ? parsed.cleaned : m.body,
    uploadedFiles: parsed ? parsed.uploads.map(fileName) : [],
    planUrls: parsed ? parsed.planUrls : [],
    attachment: m.attachmentFilename
      ? { filename: m.attachmentFilename, size: m.attachmentSize ?? null }
      : null,
    inReplyToMessageId: m.inReplyToMessageId ?? null,
    errorKind: m.errorKind ?? null,
  };
  if (m.role === "user") {
    out.state = deriveMessageState({
      message: m,
      reply: findReply(opts.context, m),
      now: opts.now,
    });
  }
  return out;
}

export interface ConsoleThreadLinkOptions {
  /** The admin's public base URL (SHIPWRIGHT_ADMIN_APP_BASE_URL). */
  baseUrl: string | undefined;
  agentId: string;
  threadId: string;
}

/**
 * Link to the console thread page, or undefined when the base URL is unset,
 * blank or not an http(s) URL.
 */
export function consoleThreadLink(
  opts: ConsoleThreadLinkOptions,
): string | undefined {
  const raw = opts.baseUrl?.trim();
  if (!raw) return undefined;
  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    return undefined;
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") return undefined;
  const root = `${base.origin}${base.pathname.replace(/\/+$/, "")}`;
  return `${root}/admin/chat/${encodeURIComponent(opts.agentId)}/threads/${encodeURIComponent(opts.threadId)}`;
}
