/**
 * admin/src/audit-actions-membership.ts
 * Audit action map: agent members and account membership (members, roles,
 * invites, account create/update/suspend). Detail (member email or id, role
 * before and after, changed account fields) is staged by the handlers through
 * audit-membership-detail.ts; never a secret or free text.
 */

import type { AuditActionEntry } from "./audit-middleware.ts";

export const AUDIT_ACTIONS_MEMBERSHIP: readonly AuditActionEntry[] = [
  {
    method: "POST",
    path: "/admin/agents/:id/members",
    action: "agent.member.add",
    targetType: "agent-member",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/members/delete",
    action: "agent.member.remove",
    targetType: "agent-member",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/accounts",
    action: "account.create",
    targetType: "account",
  },
  {
    method: "POST",
    path: "/admin/account/invite",
    action: "account.invite.create",
    targetType: "account-invite",
  },
  {
    method: "POST",
    path: "/admin/account/invites/revoke",
    action: "account.invite.revoke",
    targetType: "account-invite",
  },
  {
    method: "POST",
    path: "/admin/account/members/remove",
    action: "account.member.remove",
    targetType: "account-member",
  },
  {
    method: "POST",
    path: "/admin/account/members/promote",
    action: "account.member.promote",
    targetType: "account-member",
  },
  {
    method: "POST",
    path: "/admin/account/members/demote",
    action: "account.member.demote",
    targetType: "account-member",
  },
  {
    method: "POST",
    path: "/admin/account/rename",
    action: "account.update",
    targetType: "account",
  },
  {
    method: "POST",
    path: "/admin/accounts/:id/update",
    action: "account.update",
    targetType: "account",
    targetParam: "id",
    accountParam: "id",
  },
  {
    method: "POST",
    path: "/admin/accounts/:id/suspend",
    action: "account.suspend",
    targetType: "account",
    targetParam: "id",
    accountParam: "id",
  },
  {
    method: "POST",
    path: "/admin/accounts/:id/reactivate",
    action: "account.reactivate",
    targetType: "account",
    targetParam: "id",
    accountParam: "id",
  },
  {
    method: "POST",
    path: "/admin/accounts/:id/agents/assign",
    action: "account.agent.assign",
    targetType: "account",
    targetParam: "id",
    accountParam: "id",
  },
  {
    method: "POST",
    path: "/admin/accounts/:id/agents/unassign",
    action: "account.agent.unassign",
    targetType: "account",
    targetParam: "id",
    accountParam: "id",
  },
  {
    method: "POST",
    path: "/admin/accounts/:id/members/add",
    action: "account.member.add",
    targetType: "account-member",
    accountParam: "id",
  },
  {
    method: "POST",
    path: "/admin/accounts/:id/members/remove",
    action: "account.member.remove",
    targetType: "account-member",
    accountParam: "id",
  },
  {
    method: "POST",
    path: "/admin/accounts/:id/members/promote",
    action: "account.member.promote",
    targetType: "account-member",
    accountParam: "id",
  },
  {
    method: "POST",
    path: "/admin/accounts/:id/members/demote",
    action: "account.member.demote",
    targetType: "account-member",
    accountParam: "id",
  },
];
