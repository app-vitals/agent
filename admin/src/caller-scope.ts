/**
 * admin/src/caller-scope.ts
 *
 * Single resolver for "which agents may this caller see/act on" (SSP-2.1),
 * shared by the admin UI (assertAgentAccess, resolveAccessibleAgents), the
 * session-visibility helpers and the JSON API auth middleware.
 *
 * Resolved per request from the caller's email — the account is deliberately
 * NOT stored in the session JWT, so membership changes take effect
 * immediately. Account agents contribute to the scope only for account
 * owners; members get exactly the AgentMember-only scope. The self-serve
 * setting does not change the scope (it controls only signup and the tenant
 * pod restrictions).
 */

import type { AccountService } from "./accounts.ts";
import type { AgentMemberService } from "./agent-members.ts";

export type CallerScope =
  | { kind: "all" }
  | {
      kind: "scoped";
      accountId: string | null;
      agentIds: string[];
      /** AccountMember.role when known (resolver has the membership dep). */
      role?: ViewerRole | null;
    };

interface CallerScopeInput {
  email: string;
  isAdmin: boolean;
  /**
   * @deprecated Ignored. The self-serve setting no longer changes the scope;
   * kept optional so existing callers keep compiling.
   */
  flagEnabled?: boolean;
}

/** I/O boundary of the resolver — injected so the logic stays unit-testable. */
export interface CallerScopeDeps {
  /** Account the email belongs to, or null. */
  getAccountIdByEmail(email: string): Promise<string | null>;
  /** Ids of every agent whose accountId matches. */
  listAgentIdsByAccount(accountId: string): Promise<string[]>;
  /** Ids of agents the email holds an AgentMember row for. */
  listMemberAgentIds(email: string): Promise<string[]>;
  /**
   * Account id + AccountMember.role for the email, or null. Optional so
   * existing consumers keep compiling; when absent, the role is unknown and
   * account agents contribute as before.
   */
  getAccountMembershipByEmail?(
    email: string,
  ): Promise<{ accountId: string; role: string } | null>;
}

/** How the caller relates to the platform/account: see resolveViewerRole. */
export type ViewerRole = "admin" | "owner" | "member";

export interface ResolveViewerRoleOptions {
  email: string;
  isAdmin: boolean;
}

/**
 * The caller's role: `admin` for allowlisted callers, otherwise the
 * AccountMember.role (`owner` | `member`), or null when the caller has no
 * account. Independent of the self-serve setting.
 */
export async function resolveViewerRole(
  input: ResolveViewerRoleOptions,
  deps: Pick<CallerScopeDeps, "getAccountMembershipByEmail">,
): Promise<ViewerRole | null> {
  if (input.isAdmin) return "admin";
  const membership = await deps.getAccountMembershipByEmail?.(
    input.email.toLowerCase(),
  );
  if (membership?.role === "owner" || membership?.role === "member") {
    return membership.role;
  }
  return null;
}

export async function resolveCallerScope(
  input: CallerScopeInput,
  deps: CallerScopeDeps,
): Promise<CallerScope> {
  if (input.isAdmin) return { kind: "all" };
  const email = input.email.toLowerCase();

  const accountId = await deps.getAccountIdByEmail(email);
  // Only owners get account-wide agents; with no role dep the role is unknown
  // and the legacy behavior (account agents contribute) is kept.
  const role = accountId
    ? await resolveViewerRole({ email, isAdmin: false }, deps)
    : null;
  const includeAccountAgents =
    accountId !== null &&
    (role === "owner" || !deps.getAccountMembershipByEmail);
  const [accountAgentIds, memberAgentIds] = await Promise.all([
    includeAccountAgents && accountId
      ? deps.listAgentIdsByAccount(accountId)
      : [],
    deps.listMemberAgentIds(email),
  ]);
  return {
    kind: "scoped",
    accountId,
    agentIds: [...new Set([...accountAgentIds, ...memberAgentIds])],
    ...(role ? { role } : {}),
  };
}

export function scopeIncludesAgent(
  scope: CallerScope,
  agentId: string,
): boolean {
  return scope.kind === "all" || scope.agentIds.includes(agentId);
}

/**
 * "May administer this agent": settings that govern the account's
 * relationship to the agent (members, credentials, tokens, delete). Platform
 * admins, or the owner of the agent's own account. Everything else (members,
 * owners of another account, callers with no account) only uses the agent.
 * An unknown role or an agent with no account fails closed.
 */
export function scopeCanAdministerAgent(
  scope: CallerScope,
  agentAccountId: string | null | undefined,
): boolean {
  if (scope.kind === "all") return true;
  return (
    scope.role === "owner" &&
    scope.accountId !== null &&
    !!agentAccountId &&
    scope.accountId === agentAccountId
  );
}

/**
 * "May configure this agent": everyone who may administer it, plus members
 * of the agent itself (the caller's scope lists the agent, i.e. they hold an
 * AgentMember row, their AccountMember role is `member`, and their account is
 * the agent's). Fails closed when the role is unknown, the caller has no
 * account, the agent id is unknown, or the agent has no account. A member of
 * another agent or account, or an owner of another account, is refused.
 */
export function scopeCanConfigureAgent(
  scope: CallerScope,
  agentId: string | null | undefined,
  agentAccountId: string | null | undefined,
): boolean {
  if (scopeCanAdministerAgent(scope, agentAccountId)) return true;
  if (scope.kind === "all") return false;
  return (
    scope.role === "member" &&
    !!agentId &&
    !!agentAccountId &&
    scope.accountId === agentAccountId &&
    scope.agentIds.includes(agentId)
  );
}

/**
 * "May configure this account": platform admins, or the owner of exactly that
 * account. Members, owners of another account, callers with no account, an
 * unknown role and an unknown/empty account id all fail closed.
 */
export function scopeCanConfigureAccount(
  scope: CallerScope,
  accountId: string | null | undefined,
): boolean {
  if (scope.kind === "all") return true;
  return (
    scope.role === "owner" &&
    scope.accountId !== null &&
    !!accountId &&
    scope.accountId === accountId
  );
}

/** Account selectors a page request may carry (all optional, raw values). */
export interface AccountActorRequest {
  /** Explicit account id (path, form field). */
  accountId?: string | null;
  /** `?account=` query value. */
  account?: string | null;
  /** `?accountId=` query alias. */
  accountIdQuery?: string | null;
  /** Navbar account cookie value. */
  cookie?: string | null;
}

/** Who is acting on an account page: see {@link resolveAccountActor}. */
export type AccountActor =
  | { kind: "admin"; accountId: string | undefined }
  | { kind: "owner"; accountId: string }
  | { kind: "denied" };

/**
 * Resolves the actor for an owner-facing account page. A platform admin may
 * pick any account (`accountId` is the first non-empty selector, or undefined
 * for "all accounts"). An account owner is confined to their own account: any
 * selector naming another account is `denied`, and an empty value (the "all
 * accounts" choice) is ignored rather than honored. Members, callers without
 * an account and an unknown role are `denied`.
 */
export function resolveAccountActor(
  scope: CallerScope,
  req: AccountActorRequest = {},
): AccountActor {
  const selectors = [req.accountId, req.account, req.accountIdQuery, req.cookie]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter((v) => v !== "");
  if (scope.kind === "all") {
    return { kind: "admin", accountId: selectors[0] };
  }
  const own = scope.accountId;
  if (scope.role !== "owner" || own === null || !own) return { kind: "denied" };
  if (selectors.some((v) => v !== own)) return { kind: "denied" };
  return { kind: "owner", accountId: own };
}

/** @deprecated Use scopeCanAdministerAgent (identical behavior). */
export function scopeCanManageAgent(
  scope: CallerScope,
  agentAccountId: string | null | undefined,
): boolean {
  return scopeCanAdministerAgent(scope, agentAccountId);
}

/**
 * How a caller may read the admin UI's task-store views — Tasks, PRs and
 * Sessions (SSP-6.8). Platform admins see every account; an account user
 * (the resolver produced an accountId) sees exactly
 * their account, filtered server-side via the task-store's `?accountId=`;
 * anyone else keeps today's admin-only gate.
 */
export type TaskStoreViewScope =
  | { kind: "all" }
  | { kind: "account"; accountId: string; agentIds: string[] }
  | { kind: "none" };

export function taskStoreViewScope(scope: CallerScope): TaskStoreViewScope {
  if (scope.kind === "all") return { kind: "all" };
  if (scope.accountId === null) return { kind: "none" };
  return {
    kind: "account",
    accountId: scope.accountId,
    agentIds: scope.agentIds,
  };
}

export interface ResolveMemberRepoScopeOptions {
  listAgentRepos(agentIds: string[]): Promise<string[][]>;
}

/**
 * Repos a caller's views may show (ACM-7.5): the deduplicated union of
 * Agent.repos over the agents in their scope. `null` means unrestricted
 * (admin). Fails closed: an empty scope or any lookup failure yields `[]`
 * (no access), matching the task store's own agent-token scope.
 */
export async function resolveMemberRepoScope(
  scope: CallerScope,
  deps: ResolveMemberRepoScopeOptions,
): Promise<string[] | null> {
  if (scope.kind === "all") return null;
  if (scope.agentIds.length === 0) return [];
  try {
    const lists = await deps.listAgentRepos(scope.agentIds);
    return [...new Set(lists.flat())];
  } catch {
    return [];
  }
}

/** Per-request resolver for the caller's scope. */
export type CallerScopeResolver = (
  email: string,
  isAdmin: boolean,
) => Promise<CallerScope>;

/**
 * `_flagEnabled` is deprecated and ignored (the self-serve setting no longer
 * changes the scope); it stays as an optional parameter so existing callers
 * keep compiling.
 */
export function createCallerScopeResolver(
  deps: CallerScopeDeps,
  _flagEnabled?: boolean,
): CallerScopeResolver {
  return (email, isAdmin) => resolveCallerScope({ email, isAdmin }, deps);
}

export interface CallerScopeDepsFromServicesOptions {
  accountService: Pick<AccountService, "getByMemberEmail" | "listAgentIds"> &
    Partial<Pick<AccountService, "getMembershipByEmail">>;
  agentMemberService: Pick<AgentMemberService, "listByEmail">;
}

/** Wire the resolver's I/O to the real services. */
export function callerScopeDepsFromServices(
  services: CallerScopeDepsFromServicesOptions,
): CallerScopeDeps {
  const getMembership = services.accountService.getMembershipByEmail?.bind(
    services.accountService,
  );
  return {
    getAccountIdByEmail: async (email) =>
      (await services.accountService.getByMemberEmail(email))?.id ?? null,
    listAgentIdsByAccount: (accountId) =>
      services.accountService.listAgentIds(accountId),
    getAccountMembershipByEmail:
      getMembership && ((email) => getMembership(email)),
    listMemberAgentIds: async (email) =>
      (await services.agentMemberService.listByEmail(email)).map(
        (m) => m.agentId,
      ),
  };
}

/**
 * Resolver backed only by AgentMember rows, for hosts without account
 * services (no account ever contributes agents).
 */
export function memberOnlyCallerScopeResolver(
  agentMemberService: Pick<AgentMemberService, "listByEmail">,
): CallerScopeResolver {
  return createCallerScopeResolver({
    getAccountIdByEmail: async () => null,
    listAgentIdsByAccount: async () => [],
    listMemberAgentIds: async (email) =>
      (await agentMemberService.listByEmail(email)).map((m) => m.agentId),
  });
}

export interface AgentRepoDepsFromPrismaOptionsAgent {
  findMany(args: {
    where: { id: { in: string[] } };
    select: { repos: true };
  }): Promise<{ repos: string[] }[]>;
}

export interface AgentRepoDepsFromPrismaOptions {
  agent: AgentRepoDepsFromPrismaOptionsAgent;
}

/** Wire the repo-scope resolver's I/O to Prisma. */
export function agentRepoDepsFromPrisma(
  prisma: AgentRepoDepsFromPrismaOptions,
): Parameters<typeof resolveMemberRepoScope>[1] {
  return {
    listAgentRepos: async (agentIds) =>
      (
        await prisma.agent.findMany({
          where: { id: { in: agentIds } },
          select: { repos: true },
        })
      ).map((a) => a.repos),
  };
}
