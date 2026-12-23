/**
 * admin/e2e/real/constants.ts
 *
 * Shared constants for the real-service admin e2e layer: seeded identities,
 * ids and the throwaway secrets. Nothing here is a real credential; the whole
 * layer runs against temporary Postgres databases on the CI service container.
 */

export const SESSION_SECRET = "e2e-real-session-secret-32chars!!!!";
export const CHAT_ADMIN_TOKEN = "e2e-real-chat-admin-token";
export const SESSION_COOKIE = "admin_session";

export const EMAILS = {
  /** Platform admin: on the admin allowlist, in no account. */
  admin: "admin@e2e.test",
  owner1: "owner1@e2e.test",
  member1: "member1@e2e.test",
  owner2: "owner2@e2e.test",
} as const;

export const ACCOUNTS = {
  one: { id: "acct-e2e-1", name: "Account One" },
  two: { id: "acct-e2e-2", name: "Account Two" },
} as const;

/**
 * Agents with different repo access. member1 is an AgentMember of
 * `alpha` only; `beta` is in the same account but the member is not on it;
 * `gamma` is in the second account.
 */
export const AGENTS = {
  alpha: {
    id: "agent-e2e-alpha",
    name: "Alpha Agent",
    repos: ["e2e-org/alpha"],
    accountId: ACCOUNTS.one.id,
  },
  beta: {
    id: "agent-e2e-beta",
    name: "Beta Agent",
    repos: ["e2e-org/beta"],
    accountId: ACCOUNTS.one.id,
  },
  gamma: {
    id: "agent-e2e-gamma",
    name: "Gamma Agent",
    repos: ["e2e-org/gamma"],
    accountId: ACCOUNTS.two.id,
  },
} as const;

/**
 * Chat threads seeded through the real chat service (seed.ts `seedChatService`),
 * one per agent. Specs find the generated thread ids by listing the chat
 * service (CHAT_ADMIN_TOKEN) and matching on title.
 */
export const THREADS = {
  alpha: {
    title: "Alpha seeded thread",
    message: "alpha seeded message body",
    agent: "alpha",
  },
  beta: {
    title: "Beta seeded thread",
    message: "beta seeded message body",
    agent: "beta",
  },
  gamma: {
    title: "Gamma seeded thread",
    message: "gamma seeded message body",
    agent: "gamma",
  },
} as const;

/**
 * Account images seeded straight into the database (no registry credential):
 * one per account. The `own` image belongs to Account One (the account of
 * `alpha` and `beta`); the `foreign` one to Account Two, so assigning it to an
 * Account One agent must be rejected.
 */
export const IMAGES = {
  own: {
    id: "image-e2e-own",
    registryId: "registry-e2e-own",
    host: "registry.one.e2e.test",
    repository: "team/agent",
    tag: "1.0.0",
    accountId: ACCOUNTS.one.id,
  },
  foreign: {
    id: "image-e2e-foreign",
    registryId: "registry-e2e-foreign",
    host: "registry.two.e2e.test",
    repository: "team/agent",
    tag: "2.0.0",
    accountId: ACCOUNTS.two.id,
  },
} as const;

/** Digest the fake registry (fake-registry.preload.ts) answers with. */
export const FAKE_DIGEST = `sha256:${"b".repeat(64)}`;

/**
 * Audit events seeded straight into the database, one per account, so the
 * owner's audit page can be shown to list its own account only.
 */
export const AUDIT_EVENTS = {
  own: {
    id: "audit-e2e-own",
    action: "seed:own-account-event",
    accountId: ACCOUNTS.one.id,
  },
  other: {
    id: "audit-e2e-other",
    action: "seed:other-account-event",
    accountId: ACCOUNTS.two.id,
  },
} as const;
