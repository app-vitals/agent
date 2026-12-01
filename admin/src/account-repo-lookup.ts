/**
 * admin/src/account-repo-lookup.ts
 * AccountRepoLookupService: for each requested repo, the distinct accounts of
 * the agents that list it (case-insensitive), plus whether the deployment has
 * exactly one account.
 *
 * Agents are hard-deleted, so every existing Agent row is a live agent. An
 * agent with no account counts as the default account: the only account when
 * there is exactly one, otherwise the oldest account (createdAt, then id).
 * With no accounts at all, an account-less agent contributes nothing.
 */

import type { PrismaClient } from "../prisma/client/client.ts";

export interface RepoAccountIds {
  repo: string;
  accountIds: string[];
}

export interface AccountRepoLookupResult {
  repos: RepoAccountIds[];
  singleAccount: boolean;
  singleAccountId: string | null;
}

export class AccountRepoLookupService {
  constructor(private prisma: PrismaClient) {}

  /** Results follow first-seen request order; duplicate repos collapse. */
  async lookupByRepos(repos: string[]): Promise<AccountRepoLookupResult> {
    const accounts = await this.prisma.account.findMany({
      select: { id: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const singleAccount = accounts.length === 1;
    const singleAccountId = singleAccount ? (accounts[0]?.id ?? null) : null;
    const defaultAccountId = accounts[0]?.id ?? null;

    const unique: string[] = [];
    const seen = new Set<string>();
    for (const repo of repos) {
      if (seen.has(repo)) continue;
      seen.add(repo);
      unique.push(repo);
    }
    if (unique.length === 0) {
      return { repos: [], singleAccount, singleAccountId };
    }

    const wanted = new Set(unique.map((r) => r.toLowerCase()));
    const agents = await this.prisma.agent.findMany({
      where: { repos: { hasSome: await this.matchingCases(wanted) } },
      select: { accountId: true, repos: true },
    });

    const byRepo = new Map<string, Set<string>>();
    for (const agent of agents) {
      const accountId = agent.accountId ?? defaultAccountId;
      if (accountId === null) continue;
      for (const r of agent.repos) {
        const key = r.toLowerCase();
        if (!wanted.has(key)) continue;
        const set = byRepo.get(key) ?? new Set<string>();
        set.add(accountId);
        byRepo.set(key, set);
      }
    }

    return {
      repos: unique.map((repo) => ({
        repo,
        accountIds: [...(byRepo.get(repo.toLowerCase()) ?? [])].sort(),
      })),
      singleAccount,
      singleAccountId,
    };
  }

  /**
   * Prisma's `hasSome` is case-sensitive, so prefilter with the exact stored
   * spellings found via a case-insensitive raw match.
   */
  private async matchingCases(wanted: Set<string>): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ repo: string }[]>`
      SELECT DISTINCT r AS repo FROM "Agent", unnest("repos") AS r
      WHERE lower(r) = ANY(${[...wanted]}::text[])`;
    return rows.map((row) => row.repo);
  }
}
