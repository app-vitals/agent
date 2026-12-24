/**
 * admin/src/chat-api-schemas.ts
 * OpenAPI (Zod) schemas of the admin chat API (chat-api.ts). Request schemas
 * are permissive on purpose: unknown fields are ignored (a body claiming an
 * admin flag changes nothing) and the handlers state each rule in their own
 * 400 messages.
 */

import { z } from "@hono/zod-openapi";

export const ChatApiErrorSchema = z
  .object({
    error: z.string().openapi({ example: "Agent not found" }),
  })
  .openapi("ChatApiError");

export const ChatApiRateLimitedSchema = z
  .object({
    error: z.string().openapi({
      example: "Too many messages: at most 30 per minute",
    }),
    retryAfterSeconds: z.number().int().openapi({ example: 12 }),
    retryAt: z.string().openapi({ example: "2026-01-01T00:01:00.000Z" }),
  })
  .openapi("ChatApiRateLimited");

export const ChatApiPersonHeadersSchema = z.object({
  "x-chat-person-email": z.string().openapi({
    description:
      "Email of the person the call acts for. Their role is decided from the admin's own data on every request.",
    example: "sam@example.com",
  }),
  "x-chat-person-name": z.string().optional().openapi({
    description: "Display name stored as the author name of sent messages.",
    example: "Sam Lee",
  }),
});

export const ChatApiMessageStateSchema = z
  .object({
    state: z
      .enum([
        "queued",
        "working",
        "replied",
        "cancelled",
        "stalled",
        "incomplete",
      ])
      .openapi({ example: "working" }),
    phase: z.string().nullable().optional().openapi({ example: "reading" }),
    secondsSinceHeartbeat: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 4 }),
    cancelRequested: z.boolean().optional().openapi({ example: false }),
    replyId: z.string().nullable().optional().openapi({ example: "msg-2" }),
    errorKind: z.string().optional().openapi({ example: "timeout" }),
  })
  .openapi("ChatApiMessageState");

export const ChatApiAttachmentSchema = z
  .object({
    filename: z.string().openapi({ example: "report.pdf" }),
    size: z.number().int().nullable().openapi({ example: 1024 }),
  })
  .openapi("ChatApiAttachment");

export const ChatApiMessageSchema = z
  .object({
    id: z.string().openapi({ example: "msg-1" }),
    threadId: z.string().openapi({ example: "thread-1" }),
    role: z.string().openapi({ example: "assistant" }),
    createdAt: z.string().openapi({ example: "2026-01-01T00:00:00.000Z" }),
    authorEmail: z.string().nullable().openapi({ example: "sam@example.com" }),
    authorName: z.string().nullable().openapi({ example: "Sam Lee" }),
    origin: z.string().nullable().openapi({ example: "mcp" }),
    text: z.string().openapi({ example: "The release is not blocked." }),
    uploadedFiles: z.array(z.string()).openapi({ example: ["report.pdf"] }),
    planUrls: z.array(z.string()).openapi({ example: [] }),
    attachment: ChatApiAttachmentSchema.nullable(),
    inReplyToMessageId: z.string().nullable().openapi({ example: "msg-0" }),
    errorKind: z.string().nullable().openapi({ example: null }),
    state: ChatApiMessageStateSchema.optional(),
  })
  .openapi("ChatApiMessage");

export const ChatApiThreadSchema = z
  .object({
    id: z.string().openapi({ example: "thread-1" }),
    agentId: z.string().openapi({ example: "agent-1" }),
    title: z.string().nullable().openapi({ example: "Release status" }),
    kind: z.string().nullable().openapi({
      description: '"ask" for agent-to-agent ask threads (read-only here).',
      example: null,
    }),
    createdByEmail: z
      .string()
      .nullable()
      .openapi({ example: "sam@example.com" }),
    origin: z.string().nullable().openapi({ example: "mcp" }),
    createdAt: z.string().openapi({ example: "2026-01-01T00:00:00.000Z" }),
    lastActivityAt: z
      .string()
      .nullable()
      .openapi({ example: "2026-01-01T00:05:00.000Z" }),
    state: ChatApiMessageStateSchema.nullable().openapi({
      description: "State of the newest user message; null when none.",
    }),
    link: z.string().optional().openapi({
      description:
        "Console thread page; omitted when the admin public base URL is unset.",
      example: "https://admin.example.com/admin/chat/agent-1/threads/thread-1",
    }),
  })
  .openapi("ChatApiThread");

export const ChatApiAgentSchema = z
  .object({
    id: z.string().openapi({ example: "agent-1" }),
    name: z.string().openapi({ example: "Coding agent" }),
    accountId: z.string().nullable().openapi({ example: "account-1" }),
    sendAllowed: z.boolean().openapi({ example: true }),
    sendBlockedReason: z.string().nullable().openapi({ example: null }),
  })
  .openapi("ChatApiAgent");

export const ChatApiAgentListSchema = z
  .object({ agents: z.array(ChatApiAgentSchema) })
  .openapi("ChatApiAgentList");

export const ChatApiThreadListQuerySchema = z.object({
  q: z.string().optional().openapi({ example: "release" }),
  activitySince: z
    .string()
    .optional()
    .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  cursor: z.string().optional().openapi({ example: "eyJ0IjpudWxsfQ" }),
  limit: z.string().optional().openapi({ example: "20" }),
});

export const ChatApiThreadListSchema = z
  .object({
    threads: z.array(ChatApiThreadSchema),
    nextCursor: z.string().nullable().openapi({ example: null }),
  })
  .openapi("ChatApiThreadList");

export const ChatApiFileSchema = z
  .object({
    name: z.string().openapi({ example: "spec.md" }),
    text: z.string().optional().openapi({ example: "# Spec" }),
    contentBase64: z.string().optional().openapi({ example: "IyBTcGVj" }),
    mimeType: z.string().optional().openapi({ example: "text/markdown" }),
  })
  .openapi("ChatApiFile");

export const ChatApiSendBodySchema = z
  .object({
    text: z.string().optional().openapi({ example: "Is the release blocked?" }),
    clientRequestId: z.string().optional().openapi({
      description:
        "Idempotency key (1-200 characters) per person: a repeat returns the original message with 200.",
      example: "7f3c9a1e-5d2b-4c8a-9e61-0b4d2f7a8c13",
    }),
    file: ChatApiFileSchema.optional(),
  })
  .openapi("ChatApiSendBody");

export const ChatApiStartBodySchema = z
  .object({
    title: z.string().optional().openapi({
      description: "Required: 1 to 80 characters after trimming.",
      example: "Release status",
    }),
    text: z.string().optional().openapi({ example: "Is the release blocked?" }),
    clientRequestId: z.string().optional().openapi({
      example: "7f3c9a1e-5d2b-4c8a-9e61-0b4d2f7a8c13",
    }),
    file: ChatApiFileSchema.optional(),
    kind: z.string().optional().openapi({
      description: 'Only "chat" (or absent); ask threads cannot be started.',
      example: "chat",
    }),
  })
  .openapi("ChatApiStartBody");

export const ChatApiRenameBodySchema = z
  .object({
    title: z.string().optional().openapi({ example: "Release status" }),
  })
  .openapi("ChatApiRenameBody");

export const ChatApiStartResponseSchema = z
  .object({
    thread: ChatApiThreadSchema,
    message: ChatApiMessageSchema,
  })
  .openapi("ChatApiStartResponse");

export const ChatApiThreadPageQuerySchema = z.object({
  cursor: z.string().optional().openapi({ example: "eyJ0IjpudWxsfQ" }),
  limit: z.string().optional().openapi({ example: "20" }),
});

export const ChatApiThreadPageSchema = z
  .object({
    thread: ChatApiThreadSchema,
    messages: z.array(ChatApiMessageSchema).openapi({
      description: "Newest first.",
    }),
    nextCursor: z.string().nullable().openapi({ example: null }),
  })
  .openapi("ChatApiThreadPage");

export const ChatApiThreadResponseSchema = z
  .object({ thread: ChatApiThreadSchema })
  .openapi("ChatApiThreadResponse");

export const ChatApiMessageResponseSchema = z
  .object({
    message: ChatApiMessageSchema,
    reply: ChatApiMessageSchema.nullable().optional(),
    link: z.string().optional(),
  })
  .openapi("ChatApiMessageResponse");

export const ChatApiAgentParamsSchema = z.object({
  agentId: z.string().openapi({ example: "agent-1" }),
});

export const ChatApiThreadParamsSchema = z.object({
  agentId: z.string().openapi({ example: "agent-1" }),
  threadId: z.string().openapi({ example: "thread-1" }),
});

export const ChatApiMessageParamsSchema = z.object({
  agentId: z.string().openapi({ example: "agent-1" }),
  threadId: z.string().openapi({ example: "thread-1" }),
  messageId: z.string().openapi({ example: "msg-1" }),
});
