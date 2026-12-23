/**
 * admin/src/agent-template-members.ts
 * CFGUX-10.2: the `member` template item kind. One item per email (key = the
 * lowercased email, payload `{}`); the agent's member list is the target.
 * Sync is add-only and decided against the applied record (the emails last
 * applied, stored under `members` in Agent.templateApplied): a member missing
 * on the agent that is not in the record is added; one in the record but
 * missing on the agent was removed on purpose and is left alone. Sync never
 * removes a member. An email that cannot be added (no account membership and
 * the caller may not create one) is a conflict, not an error.
 */

import { normalizeEmail } from "./account-email.ts";
import { UnprocessableEntityError } from "./errors.ts";

/** The key of the member list in Agent.templateApplied. */
export const TEMPLATE_MEMBERS_RECORD_KEY: string = "members";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** True when `key` is a lowercased, valid email. */
export function isTemplateMemberKey(key: string): boolean {
  return key === normalizeEmail(key) && EMAIL_RE.test(key);
}

/** Throws UnprocessableEntityError (422) unless `key` is a valid email. */
export function assertTemplateMemberKey(key: string): void {
  if (!EMAIL_RE.test(normalizeEmail(key))) {
    throw new UnprocessableEntityError(
      `member ${key} must be an email address`,
    );
  }
}

/** The member list in an applied record (empty when absent or malformed). */
export function appliedMembers(applied: unknown): string[] {
  if (!applied || typeof applied !== "object" || Array.isArray(applied)) {
    return [];
  }
  const v = (applied as Record<string, unknown>)[TEMPLATE_MEMBERS_RECORD_KEY];
  return Array.isArray(v)
    ? v.filter((m): m is string => typeof m === "string")
    : [];
}

/** What Sync does with the template's members for one agent. */
export interface TemplateMemberPlan {
  /** Template members missing on the agent and not in the record: Sync adds them. */
  add: string[];
  /** Would be added, but cannot be: a preview conflict, nothing fails. */
  cannotAdd: string[];
  /** In the template and the record, missing on the agent: removed on purpose, left alone. */
  removedOnAgent: string[];
  /** In the record and on the agent but no longer in the template: remove manually. */
  noLongerInTemplate: string[];
  /** The member list to record after Sync. */
  nextApplied: string[];
}

export interface PlanTemplateMembersOptions {
  /** Emails of the merged template. */
  template: readonly string[];
  /** The agent's member emails. */
  agent: readonly string[];
  /** The record's member list (empty when there is none). */
  applied: readonly string[];
  /** True when the email can be added (account membership resolves). */
  canAdd?: (email: string) => boolean;
}

/** Pure add-only plan shared by the Sync preview and Sync itself. */
export function planTemplateMembers(
  opts: PlanTemplateMembersOptions,
): TemplateMemberPlan {
  const onAgent = new Set(opts.agent);
  const recorded = new Set(opts.applied);
  const inTemplate = new Set(opts.template);
  const add: string[] = [];
  const cannotAdd: string[] = [];
  for (const email of opts.template) {
    if (
      onAgent.has(email) ||
      recorded.has(email) ||
      add.includes(email) ||
      cannotAdd.includes(email)
    ) {
      continue;
    }
    if (opts.canAdd && !opts.canAdd(email)) cannotAdd.push(email);
    else add.push(email);
  }
  const removedOnAgent = opts.template.filter(
    (m) => recorded.has(m) && !onAgent.has(m),
  );
  const noLongerInTemplate = opts.applied.filter(
    (m) => !inTemplate.has(m) && onAgent.has(m),
  );
  // Same retention rule as repos: keep a recorded member still in the template
  // (removed on purpose stays remembered) or still on the agent (keeps its
  // Template label until removed); drop the rest; then the added ones.
  const nextApplied = [
    ...opts.applied.filter((m) => inTemplate.has(m) || onAgent.has(m)),
    ...add,
  ];
  return { add, cannotAdd, removedOnAgent, noLongerInTemplate, nextApplied };
}

/** Template (in the applied list) or Custom, per member on the agent. */
export function memberSource(
  email: string,
  applied: unknown,
): "template" | "custom" {
  return appliedMembers(applied).includes(normalizeEmail(email))
    ? "template"
    : "custom";
}

/** True when the two lists hold the same emails in the same order. */
export function sameMemberList(
  a: readonly string[],
  b: readonly string[],
): boolean {
  return a.length === b.length && a.every((m, i) => m === b[i]);
}
