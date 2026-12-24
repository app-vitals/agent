/**
 * admin/src/audit-actions-chat.ts
 * Audit action map: the admin chat API's mutating routes (chat-api.ts). The
 * handlers stage the acting person (`member`) and the origin (`mcp`) as
 * detail; the actor is the chat key.
 */

import type { AuditActionEntry } from "./audit-middleware.ts";

export const AUDIT_ACTIONS_CHAT: readonly AuditActionEntry[] = [
  {
    method: "POST",
    path: "/chat-api/agents/:agentId/threads",
    action: "chat.thread.start",
    targetType: "chat-thread",
    agentParam: "agentId",
  },
  {
    method: "PATCH",
    path: "/chat-api/agents/:agentId/threads/:threadId",
    action: "chat.thread.rename",
    targetType: "chat-thread",
    targetParam: "threadId",
    agentParam: "agentId",
  },
  {
    method: "POST",
    path: "/chat-api/agents/:agentId/threads/:threadId/messages",
    action: "chat.message.send",
    targetType: "chat-thread",
    targetParam: "threadId",
    agentParam: "agentId",
  },
  {
    method: "POST",
    path: "/chat-api/agents/:agentId/threads/:threadId/messages/:messageId/cancel",
    action: "chat.message.cancel",
    targetType: "chat-message",
    targetParam: "messageId",
    agentParam: "agentId",
  },
];
