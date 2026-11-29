/**
 * admin/src/ensure-account-member.ts
 * One shared "make sure this email has an AccountMember" operation, used by the
 * agent member add route and by member emails at agent creation.
 *
 * - An existing record is reused unchanged (even in another account).
 * - Otherwise a role=member record is created in the agent's account, or in the
 *   only Account when the agent has none and exactly one exists. No other case
 *   picks an account: the operation fails with a clear message and writes nothing.
 * - Creating a record needs a platform admin or the owner of the target account.
 * - Null memberId rows for the email are stamped either way, so a hidden agent
 *   member becomes visible again on re-add.
 */

import type { AccountMember } from "../prisma/client/client.ts";
import { normalizeEmail } from "./account-email.ts";
import type { CallerScope } from "./caller-scope.ts";
import { stampMemberId } from "./member-id-stamp.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";

/** Who is asking, as far as creating account members is concerned. */
export interface MemberCreator {
  platformAdmin: boolean;
  /** Account the caller owns, or null. */
  ownerOfAccountId: string | null;
}

/** Creator for a caller scope: platform admins, and owners of their account. */
export function creatorFromScope(scope: CallerScope): MemberCreator {
  if (scope.kind === "all")
    return { platformAdmin: true, ownerOfAccountId: null };
  return {
    platformAdmin: false,
    ownerOfAccountId: scope.role === "owner" ? scope.accountId : null,
  };
}

export type EnsureFailureCode =
  | "no_account"
  | "ambiguous_account"
  | "not_permitted";

export type EnsureAccountMemberResult =
  | { ok: true; member: AccountMember; created: boolean }
  | { ok: false; code: EnsureFailureCode; message: string };

export type AccountChoice =
  | { ok: true; accountId: string }
  | { ok: false; code: "no_account" | "ambiguous_account" };

/**
 * The account a new record goes to: the agent's own, else the only Account when
 * exactly one exists. `accountIds` need hold at most two ids.
 */
export function chooseAccountForNewMember(
  agentAccountId: string | null,
  accountIds: readonly string[],
): AccountChoice {
  if (agentAccountId) return { ok: true, accountId: agentAccountId };
  if (accountIds.length === 1)
    return { ok: true, accountId: accountIds[0] as string };
  return {
    ok: false,
    code: accountIds.length === 0 ? "no_account" : "ambiguous_account",
  };
}

export function canCreateAccountMember(
  creator: MemberCreator | undefined,
  targetAccountId: string,
): boolean {
  if (!creator) return false;
  return creator.platformAdmin || creator.ownerOfAccountId === targetAccountId;
}

const FAILURE_MESSAGES: Record<"no_account" | "ambiguous_account", string> = {
  no_account:
    "No account exists to add this person to. Create an account for them first, or assign the agent to an account.",
  ambiguous_account:
    "This agent has no account and more than one account exists, so it is unclear where to add this person. Assign the agent to an account or add the person to an account first.",
};

export async function ensureAccountMember(
  client: PrismaTransactionClient,
  input: {
    email: string;
    /** The agent's accountId; null when it has none. */
    agentAccountId: string | null;
    creator?: MemberCreator;
  },
): Promise<EnsureAccountMemberResult> {
  const email = normalizeEmail(input.email);
  const existing = await client.accountMember.findUnique({ where: { email } });
  if (existing) {
    await stampMemberId(client, email, existing.id);
    return { ok: true, member: existing, created: false };
  }

  const accountIds = input.agentAccountId
    ? []
    : (await client.account.findMany({ select: { id: true }, take: 2 })).map(
        (a) => a.id,
      );
  const choice = chooseAccountForNewMember(input.agentAccountId, accountIds);
  if (!choice.ok) {
    return {
      ok: false,
      code: choice.code,
      message: FAILURE_MESSAGES[choice.code],
    };
  }
  if (!canCreateAccountMember(input.creator, choice.accountId)) {
    return {
      ok: false,
      code: "not_permitted",
      message: `${email} has no account membership yet. Only a platform admin or an owner of the account can add someone new; ask one of them to add ${email} first.`,
    };
  }

  // upsert is a single INSERT ... ON CONFLICT, so a concurrent creator of the
  // same email cannot abort the surrounding transaction.
  const member = await client.accountMember.upsert({
    where: { email },
    create: { accountId: choice.accountId, email, role: "member" },
    update: {},
  });
  await stampMemberId(client, email, member.id);
  return { ok: true, member, created: true };
}
