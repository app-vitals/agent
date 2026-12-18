/**
 * admin/src/agent-template-repos.ts
 * CFGUX-8.4: the `repo` template item kind. One item per `org/repo` (key =
 * the repo name, payload `{}`); the agent's repo list is the target. Sync is
 * add-only and decided against the applied record (the repo list last
 * applied, stored under `repos` in Agent.templateApplied): a repo missing on
 * the agent that is not in the record is added; one in the record but missing
 * on the agent was removed on purpose and is left alone. Sync never removes a
 * repo.
 */

import { findRepoNameCollisions } from "@app-vitals/agent-lib/clone-plan";
import { isOrgRepo } from "@app-vitals/agent-lib/org-repo";
import { UnprocessableEntityError } from "./errors.ts";

/** The key of the repo list in Agent.templateApplied. */
export const TEMPLATE_REPOS_RECORD_KEY: string = "repos";

/**
 * Throws UnprocessableEntityError (422) unless `key` is a valid `org/repo`,
 * the same check the agent's repo list uses.
 */
export function assertTemplateRepoKey(key: string): void {
  if (!isOrgRepo(key)) {
    throw new UnprocessableEntityError(
      `repo ${key} must be in org/repo format`,
    );
  }
}

/** The repo list in an applied record (empty when absent or malformed). */
export function appliedRepos(applied: unknown): string[] {
  if (!applied || typeof applied !== "object" || Array.isArray(applied)) {
    return [];
  }
  const v = (applied as Record<string, unknown>)[TEMPLATE_REPOS_RECORD_KEY];
  return Array.isArray(v)
    ? v.filter((r): r is string => typeof r === "string")
    : [];
}

/** What Sync does with the template's repos for one agent. */
export interface TemplateRepoPlan {
  /** Template repos missing on the agent and not in the record: Sync adds them. */
  add: string[];
  /** In the template and the record, missing on the agent: removed on purpose, left alone. */
  removedOnAgent: string[];
  /** In the record and on the agent but no longer in the template: remove manually. */
  noLongerInTemplate: string[];
  /** The repo list to record after Sync. */
  nextApplied: string[];
}

export interface PlanTemplateReposOptions {
  /** Repos of the merged template. */
  template: readonly string[];
  /** The agent's repos. */
  agent: readonly string[];
  /** The record's repo list (empty when there is none). */
  applied: readonly string[];
  /** Optional filter: true when the repo can be added (e.g. no folder-name collision). */
  canAdd?: (repo: string, current: readonly string[]) => boolean;
}

/** Pure add-only plan shared by the Sync preview and Sync itself. */
export function planTemplateRepos(
  opts: PlanTemplateReposOptions,
): TemplateRepoPlan {
  const onAgent = new Set(opts.agent);
  const recorded = new Set(opts.applied);
  const inTemplate = new Set(opts.template);
  const add: string[] = [];
  const current = [...opts.agent];
  for (const repo of opts.template) {
    if (onAgent.has(repo) || recorded.has(repo) || add.includes(repo)) continue;
    if (opts.canAdd && !opts.canAdd(repo, current)) continue;
    add.push(repo);
    current.push(repo);
  }
  const removedOnAgent = opts.template.filter(
    (r) => recorded.has(r) && !onAgent.has(r),
  );
  const noLongerInTemplate = opts.applied.filter(
    (r) => !inTemplate.has(r) && onAgent.has(r),
  );
  // Keep every recorded repo that is still in the template (so a repo removed
  // on the agent stays "removed on purpose") or still on the agent (so it keeps
  // its Template label until removed); drop the rest; then the added ones.
  const nextApplied = [
    ...opts.applied.filter((r) => inTemplate.has(r) || onAgent.has(r)),
    ...add,
  ];
  return { add, removedOnAgent, noLongerInTemplate, nextApplied };
}

/** Template (in the applied list) or Custom, per repo on the agent. */
export function repoSource(
  repo: string,
  applied: unknown,
): "template" | "custom" {
  return appliedRepos(applied).includes(repo) ? "template" : "custom";
}

/**
 * True when adding `repo` to `current` would make it share a clone folder
 * (`repos/<name>`) with a repo of another owner.
 */
export function repoNameCollides(
  repo: string,
  current: readonly string[],
): boolean {
  return findRepoNameCollisions([...current, repo]).some(
    (c) => c.repo === repo,
  );
}

/** True when the two lists hold the same repos in the same order. */
export function sameRepoList(
  a: readonly string[],
  b: readonly string[],
): boolean {
  return a.length === b.length && a.every((r, i) => r === b[i]);
}
