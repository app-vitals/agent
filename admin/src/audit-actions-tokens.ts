/**
 * admin/src/audit-actions-tokens.ts
 * Audit action map: agent API tokens and other credentials. Detail carries
 * token ids only, never a token string.
 */

import type { AuditActionEntry } from "./audit-middleware.ts";

export const AUDIT_ACTIONS_TOKENS: readonly AuditActionEntry[] = [
  {
    method: "POST",
    path: "/agents/:id/tokens",
    action: "agent.token.create",
    targetType: "agent-token",
    agentParam: "id",
  },
  {
    method: "DELETE",
    path: "/agents/:id/tokens/:tokenId",
    action: "agent.token.revoke",
    targetType: "agent-token",
    targetParam: "tokenId",
    agentParam: "id",
    describe: ({ params }) =>
      params.tokenId ? { tokenId: params.tokenId } : undefined,
  },
  {
    method: "POST",
    path: "/admin/agents/:id/tokens/:tokenId/revoke",
    action: "agent.token.revoke",
    targetType: "agent-token",
    targetParam: "tokenId",
    agentParam: "id",
    describe: ({ params }) =>
      params.tokenId ? { tokenId: params.tokenId } : undefined,
  },
  {
    method: "POST",
    path: "/admin/agents/:id/tokens",
    action: "agent.token.create",
    targetType: "agent-token",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/agents/:id/chat-credentials",
    action: "agent.chat-credential.create",
    targetType: "chat-credential",
    agentParam: "id",
  },
  {
    method: "DELETE",
    path: "/agents/:id/chat-credentials/:tokenId",
    action: "agent.chat-credential.revoke",
    targetType: "chat-credential",
    targetParam: "tokenId",
    agentParam: "id",
    describe: ({ params }) =>
      params.tokenId ? { tokenId: params.tokenId, kind: "chat" } : undefined,
  },
  {
    method: "POST",
    path: "/agents/:id/chat-tokens/daily",
    action: "agent.chat-token-usage.record",
    targetType: "chat-token-usage",
    agentParam: "id",
  },
];
