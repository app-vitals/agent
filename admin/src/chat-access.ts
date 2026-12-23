/**
 * admin/src/chat-access.ts
 *
 * One module answers the console chat access questions: may this caller see an
 * agent's chat (maySee), may they send/start/rename (maySend, returns the
 * blocking message or null), and does a thread belong to the URL's agent
 * (threadBelongsToAgent). The I/O is injected so the rule matrix is unit-testable.
 *
 * Rules: platform admins see every agent; owners their account's agents plus
 * memberships; members their AgentMember rows (all via the caller scope).
 * Non-admin sends are refused for suspended / trial-expired accounts; history
 * stays readable. The thread must belong to the URL's agent for everyone,
 * admins included.
 */

import {
  type CallerScopeResolver,
  scopeIncludesAgent,
} from "./caller-scope.ts";

/** I/O boundary of the chat access rules. */
export interface ChatAccessDeps {
  callerScopeResolver: CallerScopeResolver;
  /**
   * Agent id a thread belongs to; throws when the lookup fails. Absent when no
   * chat service is configured: thread ownership is then not checked.
   */
  getThreadAgentId?(threadId: string): Promise<string>;
  /** Account id of an agent, or null when it has none / is unknown. */
  getAgentAccountId?(agentId: string): Promise<string | null>;
  /** Status of an account, or null when unknown. */
  getAccountStatus?(accountId: string): Promise<string | null>;
}

export interface MaySeeOptions {
  email: string;
  isAdmin: boolean;
  agentId: string;
  threadId?: string;
}

export interface MaySendOptions {
  isAdmin: boolean;
  agentId: string;
}

export interface ChatAccess {
  maySee(opts: MaySeeOptions): Promise<boolean>;
  /** The message explaining why sending is blocked, or null when allowed. */
  maySend(opts: MaySendOptions): Promise<string | null>;
  /** Fail-closed: a lookup failure counts as not belonging. */
  threadBelongsToAgent(agentId: string, threadId: string): Promise<boolean>;
}

export function createChatAccess(deps: ChatAccessDeps): ChatAccess {
  async function threadBelongsToAgent(
    agentId: string,
    threadId: string,
  ): Promise<boolean> {
    if (!deps.getThreadAgentId) return true;
    try {
      return (await deps.getThreadAgentId(threadId)) === agentId;
    } catch {
      return false;
    }
  }

  return {
    threadBelongsToAgent,
    async maySee(opts) {
      if (!opts.isAdmin) {
        if (!opts.agentId) return false;
        const scope = await deps.callerScopeResolver(opts.email, false);
        if (!scopeIncludesAgent(scope, opts.agentId)) return false;
      }
      if (!opts.threadId) return true;
      return threadBelongsToAgent(opts.agentId, opts.threadId);
    },
    async maySend(opts) {
      if (opts.isAdmin || !deps.getAgentAccountId || !deps.getAccountStatus) {
        return null;
      }
      const accountId = await deps.getAgentAccountId(opts.agentId);
      if (!accountId) return null;
      const status = await deps.getAccountStatus(accountId);
      if (status === "suspended") {
        return "This account is suspended — chat messages can't be sent. Contact support to reactivate it.";
      }
      if (status === "trial_expired") {
        return "This account's trial has expired — chat messages can't be sent. Upgrade to continue.";
      }
      return null;
    },
  };
}
