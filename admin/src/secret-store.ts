/**
 * admin/src/secret-store.ts
 * Write-only secret store: secrets owned by an account (AccountSecret) or by
 * one agent (AgentSecret), and attachments of account secrets to an agent or
 * a template (AccountSecretAttachment) with a delivery choice.
 *
 * - Values are encrypted with the strict TokenCrypto (makeStrictTokenCrypto).
 *   Without SHIPWRIGHT_ENCRYPTION_KEY the store is closed: every write and
 *   every resolve answers 503 and nothing is stored in plain text.
 * - No read returns a value. Only the resolve*Secrets() methods decrypt, for
 *   the server-side config composition (secret-references.ts). Messages and
 *   logs carry names, ids and failure classes, never a value.
 * - A new account secret reaches no agent. It reaches an agent through a
 *   direct attachment, or through an attachment to a template the agent
 *   follows (its account's template for its type or the all-types template,
 *   while it is not detached). An agent secret overrides an account secret of
 *   the same name. Between account sources: direct attachment, then the
 *   type template, then the all-types template.
 * - A template item naming a shared secret attaches it to the template
 *   (syncTemplateSecretAttachments, managedBy "template-item"); the attachment
 *   goes when no item names it, unless the owner has since chosen its delivery.
 * - Delivery is 'broker' (default: the agent gets a placeholder) or 'exposed'
 *   (the value is in the agent's env). Platform-only names (the child-env
 *   denylist RUNTIME_ONLY_ENV_VARS: chat and voice tokens) can never be
 *   exposed; the rule is checked on every write that sets a delivery, and a
 *   stored 'exposed' on such a name still resolves to 'broker'.
 * - An attachment counts only while its target is in the secret's account: an
 *   agent or template moved to another account stops receiving the secret.
 *   Deleting an agent, a template, a secret or an account removes its rows
 *   (cascade).
 */

import { RUNTIME_ONLY_ENV_VARS } from "@app-vitals/agent-lib/child-env";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  ApiError,
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";
import { secretsEqual } from "./secrets-equal.ts";
import {
  failSecretRead,
  SecretDecryptError,
  type TokenCrypto,
} from "./token-crypto.ts";

// ─── Rules ────────────────────────────────────────────────────────────────────

/** How a secret reaches the agent. */
export type SecretDelivery = "broker" | "exposed";

/** Upper-case env-var names only, so no case variant of a name can exist. */
const SECRET_NAME_PATTERN: RegExp = /^[A-Z_][A-Z0-9_]{0,127}$/;

/** Largest accepted value, in characters. */
const SECRET_VALUE_MAX_LENGTH: number = 65_536;

/** Validates a secret name. 422 (naming the rule, not echoing a value). */
export function validateSecretName(name: unknown): string {
  if (typeof name !== "string" || !SECRET_NAME_PATTERN.test(name)) {
    throw new UnprocessableEntityError(
      "name must be an upper-case env var name (A-Z, 0-9 and _, not starting with a digit, at most 128 characters)",
    );
  }
  return name;
}

/** Validates a secret value. Messages never include the value. */
export function validateSecretValue(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new UnprocessableEntityError("value must be a non-empty string");
  }
  if (value.length > SECRET_VALUE_MAX_LENGTH) {
    throw new UnprocessableEntityError(
      `value must be at most ${SECRET_VALUE_MAX_LENGTH} characters`,
    );
  }
  return value;
}

/** Validates a delivery choice. */
export function validateSecretDelivery(delivery: unknown): SecretDelivery {
  if (delivery === "broker" || delivery === "exposed") return delivery;
  throw new UnprocessableEntityError("delivery must be 'broker' or 'exposed'");
}

/**
 * Whether `name` is a platform-only secret the agent must never read: the
 * runtime-only child-env denylist (Slack, voice and task-store admin tokens).
 * Case-insensitive, so a lower-case variant is caught too.
 */
export function isPlatformOnlySecretName(name: string): boolean {
  const upper = name.toUpperCase();
  return RUNTIME_ONLY_ENV_VARS.includes(upper);
}

/** 422 when `delivery` would expose a platform-only name. */
export function assertDeliveryAllowed(
  name: string,
  delivery: SecretDelivery,
): void {
  if (delivery === "exposed" && isPlatformOnlySecretName(name)) {
    throw new UnprocessableEntityError(
      `${name} is a platform-only secret and cannot be exposed to the agent; use delivery 'broker'`,
    );
  }
}

/** The delivery that applies: a platform-only name is always brokered. */
export function effectiveDelivery(
  name: string,
  stored: string,
): SecretDelivery {
  if (isPlatformOnlySecretName(name)) return "broker";
  return stored === "exposed" ? "exposed" : "broker";
}

// ─── Effective secrets (pure) ─────────────────────────────────────────────────

/** An agent's own secret, without its value. */
export interface OwnSecretRef {
  id: string;
  name: string;
  delivery: SecretDelivery;
}

/** An account secret reaching an agent through one attachment. */
export interface AttachedSecretRef {
  name: string;
  secretId: string;
  attachmentId: string;
  delivery: SecretDelivery;
}

export interface PickEffectiveSecretsInput {
  own: readonly OwnSecretRef[];
  /** Attached to the agent itself. */
  direct: readonly AttachedSecretRef[];
  /** Attached to the account's template for the agent's type. */
  typeTemplate: readonly AttachedSecretRef[];
  /** Attached to the account's all-types template. */
  anyTemplate: readonly AttachedSecretRef[];
}

/** One secret the agent receives, without its value. */
export interface EffectiveSecret {
  name: string;
  /** Whose secret it is. */
  source: "agent" | "account";
  /** How it reaches the agent: its own row or a direct attachment ("agent"), or a template. */
  via: "agent" | "template";
  delivery: SecretDelivery;
  /** Set for an account secret. */
  secretId?: string;
  /** Set for an account secret. */
  attachmentId?: string;
  /** Set for an agent secret. */
  agentSecretId?: string;
  /** Account secret ids of the same name this one shadows. */
  overrides?: string[];
}

/**
 * The secrets an agent receives, one per name, sorted by name. Precedence:
 * own secret, direct attachment, type template, all-types template. Pure.
 */
export function pickEffectiveSecrets(
  input: PickEffectiveSecretsInput,
): EffectiveSecret[] {
  const byName = new Map<string, EffectiveSecret>();
  const shadowed = new Map<string, string[]>();
  for (const o of input.own) {
    byName.set(o.name, {
      name: o.name,
      source: "agent",
      via: "agent",
      delivery: effectiveDelivery(o.name, o.delivery),
      agentSecretId: o.id,
    });
  }
  const layers: Array<[readonly AttachedSecretRef[], "agent" | "template"]> = [
    [input.direct, "agent"],
    [input.typeTemplate, "template"],
    [input.anyTemplate, "template"],
  ];
  for (const [refs, via] of layers) {
    for (const r of refs) {
      if (byName.has(r.name)) {
        const list = shadowed.get(r.name) ?? [];
        if (!list.includes(r.secretId)) list.push(r.secretId);
        shadowed.set(r.name, list);
        continue;
      }
      byName.set(r.name, {
        name: r.name,
        source: "account",
        via,
        delivery: effectiveDelivery(r.name, r.delivery),
        secretId: r.secretId,
        attachmentId: r.attachmentId,
      });
    }
  }
  return [...byName.values()]
    .map((e) => {
      const overrides = (shadowed.get(e.name) ?? []).filter(
        (id) => id !== e.secretId,
      );
      return overrides.length > 0 ? { ...e, overrides } : e;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ─── Views ────────────────────────────────────────────────────────────────────

/** An agent attached directly to an account secret. */
export interface SecretAgentUse {
  attachmentId: string;
  agentId: string;
  agentName: string;
  delivery: SecretDelivery;
}

/** An agent that follows a template an account secret is attached to. */
export interface SecretTemplateFollower {
  agentId: string;
  agentName: string;
}

/** A template an account secret is attached to. */
export interface SecretTemplateUse {
  attachmentId: string;
  templateId: string;
  /** The template's type; null for the all-types template. */
  specialty: string | null;
  delivery: SecretDelivery;
  /** Agents of the account that follow the template (not detached). */
  agents: SecretTemplateFollower[];
}

export interface AccountSecretUsage {
  agents: SecretAgentUse[];
  templates: SecretTemplateUse[];
}

/** An account secret as every read shows it: never a value. */
export interface AccountSecretView {
  id: string;
  accountId: string;
  name: string;
  createdAt: Date;
  /** When the value last changed. */
  updatedAt: Date;
  usage: AccountSecretUsage;
}

/** An agent's own secret as every read shows it: never a value. */
export interface AgentSecretView {
  id: string;
  agentId: string;
  name: string;
  delivery: SecretDelivery;
  createdAt: Date;
  updatedAt: Date;
}

/** An attachment of an account secret. */
export interface AccountSecretAttachmentView {
  id: string;
  secretId: string;
  agentId: string | null;
  templateId: string | null;
  delivery: SecretDelivery;
  createdAt: Date;
  updatedAt: Date;
}

/** An effective secret with its decrypted value, for config composition. */
export interface ResolvedAgentSecret extends EffectiveSecret {
  value: string;
}

export interface CreateAccountSecretInput {
  name: string;
  value: string;
}

/** Exactly one of agentId / templateId. */
export interface AttachAccountSecretInput {
  agentId?: string | null;
  templateId?: string | null;
  delivery?: SecretDelivery;
}

export interface SetAgentSecretInput {
  /** Required when the secret does not exist yet. */
  value?: string;
  /** Defaults to 'broker' on create; unchanged on replace when omitted. */
  delivery?: SecretDelivery;
}

/** A stored secret compared with a value, without returning either. */
export interface AccountSecretMatch {
  secretId: string;
  same: boolean;
}

/** The secret an agent receives under a name, compared with a value. */
export interface EffectiveSecretMatch {
  secret: EffectiveSecret;
  same: boolean;
}

export interface DeleteAccountSecretOptions {
  /** Delete even while agents or templates use it. */
  confirm?: boolean;
}

// ─── Template item attachments ────────────────────────────────────────────────

/** `managedBy` of an attachment a template item made. */
export const TEMPLATE_ITEM_ATTACHMENT: string = "template-item";

export interface SyncTemplateSecretAttachmentsOptions {
  accountId: string;
  templateId: string;
  /** Every shared secret name the template's items now reference. */
  referenced: readonly string[];
  /** The names set by this write; each must be a secret of the account. */
  written: readonly string[];
}

/**
 * Keeps a template's attachments in step with its items' shared references,
 * inside the template write's transaction. Attaches the written names
 * (delivery 'broker') and removes the attachments it made whose name no item
 * references. Attachments made by hand are never changed. 422 for a written
 * name the account has no secret for. Authorization is the caller's: the
 * template service admits admins and the account's owners only.
 */
export async function syncTemplateSecretAttachments(
  db: PrismaTransactionClient,
  opts: SyncTemplateSecretAttachmentsOptions,
): Promise<void> {
  const { accountId, templateId } = opts;
  const written = [...new Set(opts.written)];
  const secrets =
    written.length === 0
      ? []
      : await db.accountSecret.findMany({
          where: { accountId, name: { in: written } },
          select: { id: true, name: true },
        });
  const found = new Set(secrets.map((s) => s.name));
  const unknown = written.find((name) => !found.has(name));
  if (unknown !== undefined) {
    throw new UnprocessableEntityError(
      `no account secret named ${unknown}; create it before a template shares it`,
    );
  }
  await db.accountSecretAttachment.deleteMany({
    where: {
      templateId,
      managedBy: TEMPLATE_ITEM_ATTACHMENT,
      secret: { name: { notIn: [...opts.referenced] } },
    },
  });
  if (secrets.length > 0) {
    await db.accountSecretAttachment.createMany({
      data: secrets.map((s) => ({
        secretId: s.id,
        templateId,
        delivery: "broker",
        managedBy: TEMPLATE_ITEM_ATTACHMENT,
      })),
      skipDuplicates: true,
    });
  }
}

// ─── Service ──────────────────────────────────────────────────────────────────

const STORE_UNAVAILABLE =
  "secret store unavailable: SHIPWRIGHT_ENCRYPTION_KEY is not configured";

function prismaCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function toDelivery(stored: string): SecretDelivery {
  return stored === "exposed" ? "exposed" : "broker";
}

interface FollowerAgent {
  id: string;
  name: string;
  specialty: string;
  templateDetached: boolean;
}

function followsTemplate(
  agent: FollowerAgent,
  template: { specialty: string | null },
): boolean {
  return (
    !agent.templateDetached &&
    (template.specialty === null || template.specialty === agent.specialty)
  );
}

const ATTACHMENT_SELECT = {
  id: true,
  secretId: true,
  agentId: true,
  templateId: true,
  delivery: true,
  createdAt: true,
  updatedAt: true,
} as const;

export class SecretStoreService {
  /**
   * @param crypto strict crypto (makeStrictTokenCrypto); null when no key is
   *   configured, which closes every write and resolve with a 503.
   */
  constructor(
    private readonly prisma: PrismaClient,
    private readonly crypto: TokenCrypto | null,
  ) {}

  private requireCrypto(): TokenCrypto {
    if (!this.crypto) throw new ApiError(503, STORE_UNAVAILABLE);
    return this.crypto;
  }

  // ── Account secrets ────────────────────────────────────────────────────────

  /** The account's secrets with their usage. Never a value. */
  async listAccountSecrets(accountId: string): Promise<AccountSecretView[]> {
    const [rows, agents] = await Promise.all([
      this.prisma.accountSecret.findMany({
        where: { accountId },
        select: {
          id: true,
          accountId: true,
          name: true,
          createdAt: true,
          updatedAt: true,
          attachments: {
            select: {
              id: true,
              delivery: true,
              agent: { select: { id: true, name: true, accountId: true } },
              template: {
                select: { id: true, specialty: true, accountId: true },
              },
            },
            orderBy: { createdAt: "asc" },
          },
        },
        orderBy: { name: "asc" },
      }),
      this.prisma.agent.findMany({
        where: { accountId },
        select: {
          id: true,
          name: true,
          specialty: true,
          templateDetached: true,
        },
        orderBy: { name: "asc" },
      }),
    ]);
    return rows.map((row) => {
      const usage: AccountSecretUsage = { agents: [], templates: [] };
      for (const a of row.attachments) {
        if (a.agent && a.agent.accountId === accountId) {
          usage.agents.push({
            attachmentId: a.id,
            agentId: a.agent.id,
            agentName: a.agent.name,
            delivery: toDelivery(a.delivery),
          });
        } else if (a.template && a.template.accountId === accountId) {
          const template = a.template;
          usage.templates.push({
            attachmentId: a.id,
            templateId: template.id,
            specialty: template.specialty,
            delivery: toDelivery(a.delivery),
            agents: agents
              .filter((ag) => followsTemplate(ag, template))
              .map((ag) => ({ agentId: ag.id, agentName: ag.name })),
          });
        }
      }
      return {
        id: row.id,
        accountId: row.accountId,
        name: row.name,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        usage,
      };
    });
  }

  /** One account secret with its usage. 404 when not in the account. */
  async getAccountSecret(
    accountId: string,
    secretId: string,
  ): Promise<AccountSecretView> {
    const found = (await this.listAccountSecrets(accountId)).find(
      (s) => s.id === secretId,
    );
    if (!found) throw new NotFoundError("secret not found");
    return found;
  }

  /**
   * Creates an account secret, attached to nothing. 404 for an unknown
   * account, 409 when the name exists (also under a concurrent create).
   */
  async createAccountSecret(
    accountId: string,
    input: CreateAccountSecretInput,
  ): Promise<AccountSecretView> {
    const name = validateSecretName(input.name);
    const value = validateSecretValue(input.value);
    const crypto = this.requireCrypto();
    const account = await this.prisma.account.findUnique({
      where: { id: accountId },
      select: { id: true },
    });
    if (!account) throw new NotFoundError("account not found");
    let id: string;
    try {
      id = (
        await this.prisma.accountSecret.create({
          data: { accountId, name, valueEncrypted: crypto.encrypt(value) },
          select: { id: true },
        })
      ).id;
    } catch (err) {
      if (prismaCode(err) === "P2002") {
        throw new ConflictError(`secret ${name} already exists`);
      }
      if (prismaCode(err) === "P2003") {
        throw new NotFoundError("account not found");
      }
      throw err;
    }
    return this.getAccountSecret(accountId, id);
  }

  /** Replaces an account secret's value. 404 when not in the account. */
  async replaceAccountSecretValue(
    accountId: string,
    secretId: string,
    value: string,
  ): Promise<AccountSecretView> {
    const valid = validateSecretValue(value);
    const crypto = this.requireCrypto();
    const { count } = await this.prisma.accountSecret.updateMany({
      where: { id: secretId, accountId },
      data: { valueEncrypted: crypto.encrypt(valid), updatedAt: new Date() },
    });
    if (count === 0) throw new NotFoundError("secret not found");
    return this.getAccountSecret(accountId, secretId);
  }

  /**
   * Deletes an account secret and its attachments. While agents or templates
   * use it, refused with a 409 that names them unless `confirm` is set.
   * Returns the usage the secret had.
   */
  async deleteAccountSecret(
    accountId: string,
    secretId: string,
    opts: DeleteAccountSecretOptions = {},
  ): Promise<AccountSecretView> {
    const secret = await this.getAccountSecret(accountId, secretId);
    const { agents, templates } = secret.usage;
    if (!opts.confirm && (agents.length > 0 || templates.length > 0)) {
      const names = [
        ...agents.map((a) => `agent ${a.agentName}`),
        ...templates.map(
          (t) =>
            `template ${t.specialty ?? "all types"} (${t.agents.length} agent(s))`,
        ),
      ];
      throw new ConflictError(
        `secret ${secret.name} is in use by ${names.join(", ")}; repeat with confirm=true to delete it`,
      );
    }
    await this.prisma.accountSecret.deleteMany({
      where: { id: secretId, accountId },
    });
    return secret;
  }

  /**
   * Whether the account's secret of this name holds `value`, compared in
   * constant time; null when it has none. Server-side only, for moving an
   * old copy (secret-moves.ts). The caller authorizes: only an admin or the
   * account owner may learn whether two values match.
   */
  async matchAccountSecret(
    accountId: string,
    name: string,
    value: string,
  ): Promise<AccountSecretMatch | null> {
    const crypto = this.requireCrypto();
    const row = await this.prisma.accountSecret.findFirst({
      where: { accountId, name },
      select: { id: true, valueEncrypted: true },
    });
    if (!row) return null;
    return {
      secretId: row.id,
      same: secretsEqual(crypto.decrypt(row.valueEncrypted), value),
    };
  }

  // ── Attachments ────────────────────────────────────────────────────────────

  private async secretInAccount(
    accountId: string,
    secretId: string,
  ): Promise<{ id: string; name: string }> {
    const secret = await this.prisma.accountSecret.findFirst({
      where: { id: secretId, accountId },
      select: { id: true, name: true },
    });
    if (!secret) throw new NotFoundError("secret not found");
    return secret;
  }

  /**
   * Attaches an account secret to one agent or one template of the same
   * account. 422 for no or two targets or a refused delivery, 404 for an
   * unknown secret or a target outside the account, 409 when already attached.
   */
  async attachAccountSecret(
    accountId: string,
    secretId: string,
    input: AttachAccountSecretInput,
  ): Promise<AccountSecretAttachmentView> {
    const agentId = input.agentId ?? null;
    const templateId = input.templateId ?? null;
    if ((agentId === null) === (templateId === null)) {
      throw new UnprocessableEntityError(
        "name exactly one of agentId or templateId",
      );
    }
    const delivery = validateSecretDelivery(input.delivery ?? "broker");
    const secret = await this.secretInAccount(accountId, secretId);
    assertDeliveryAllowed(secret.name, delivery);
    if (agentId !== null) {
      const agent = await this.prisma.agent.findFirst({
        where: { id: agentId, accountId },
        select: { id: true },
      });
      if (!agent) throw new NotFoundError("agent not found in this account");
    } else {
      const template = await this.prisma.agentTemplate.findFirst({
        where: { id: templateId as string, accountId },
        select: { id: true },
      });
      if (!template) {
        throw new NotFoundError("template not found in this account");
      }
    }
    try {
      return toAttachmentView(
        await this.prisma.accountSecretAttachment.create({
          data: { secretId, agentId, templateId, delivery },
          select: ATTACHMENT_SELECT,
        }),
      );
    } catch (err) {
      if (prismaCode(err) === "P2002") {
        throw new ConflictError(
          `secret ${secret.name} is already attached to that ${agentId ? "agent" : "template"}`,
        );
      }
      if (prismaCode(err) === "P2003") {
        throw new NotFoundError("secret or target not found");
      }
      throw err;
    }
  }

  /** Changes an attachment's delivery. Re-checks the platform-only rule. */
  async updateAttachmentDelivery(
    accountId: string,
    secretId: string,
    attachmentId: string,
    delivery: SecretDelivery,
  ): Promise<AccountSecretAttachmentView> {
    const valid = validateSecretDelivery(delivery);
    const secret = await this.secretInAccount(accountId, secretId);
    assertDeliveryAllowed(secret.name, valid);
    const { count } = await this.prisma.accountSecretAttachment.updateMany({
      where: { id: attachmentId, secretId },
      // Choosing a delivery takes the attachment over from the template item.
      data: { delivery: valid, managedBy: null },
    });
    if (count === 0) throw new NotFoundError("attachment not found");
    const row = await this.prisma.accountSecretAttachment.findUnique({
      where: { id: attachmentId },
      select: ATTACHMENT_SELECT,
    });
    if (!row) throw new NotFoundError("attachment not found");
    return toAttachmentView(row);
  }

  /** Removes an attachment. Returns it (ids only). */
  async detachAccountSecret(
    accountId: string,
    secretId: string,
    attachmentId: string,
  ): Promise<AccountSecretAttachmentView> {
    await this.secretInAccount(accountId, secretId);
    const row = await this.prisma.accountSecretAttachment.findFirst({
      where: { id: attachmentId, secretId },
      select: ATTACHMENT_SELECT,
    });
    if (!row) throw new NotFoundError("attachment not found");
    await this.prisma.accountSecretAttachment.deleteMany({
      where: { id: attachmentId, secretId },
    });
    return toAttachmentView(row);
  }

  // ── Agent secrets ──────────────────────────────────────────────────────────

  /** The agent's own secrets. Never a value. */
  async listAgentSecrets(agentId: string): Promise<AgentSecretView[]> {
    const rows = await this.prisma.agentSecret.findMany({
      where: { agentId },
      select: {
        id: true,
        agentId: true,
        name: true,
        delivery: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { name: "asc" },
    });
    return rows.map((r) => ({ ...r, delivery: toDelivery(r.delivery) }));
  }

  /**
   * Creates or replaces one of the agent's own secrets. A create needs a
   * value; a replace may change the value, the delivery or both. 404 for an
   * unknown agent, 409 when a concurrent create won the name.
   */
  async setAgentSecret(
    agentId: string,
    name: string,
    input: SetAgentSecretInput,
  ): Promise<AgentSecretView> {
    const valid = validateSecretName(name);
    const crypto = this.requireCrypto();
    const delivery =
      input.delivery === undefined
        ? undefined
        : validateSecretDelivery(input.delivery);
    const value =
      input.value === undefined ? undefined : validateSecretValue(input.value);
    if (value === undefined && delivery === undefined) {
      throw new UnprocessableEntityError("set a value, a delivery or both");
    }
    if (delivery) assertDeliveryAllowed(valid, delivery);
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { id: true },
    });
    if (!agent) throw new NotFoundError("agent not found");
    const existing = await this.prisma.agentSecret.findUnique({
      where: { agentId_name: { agentId, name: valid } },
      select: { id: true },
    });
    try {
      if (!existing) {
        if (value === undefined) {
          throw new UnprocessableEntityError(
            "value is required to create a secret",
          );
        }
        await this.prisma.agentSecret.create({
          data: {
            agentId,
            name: valid,
            valueEncrypted: crypto.encrypt(value),
            delivery: delivery ?? "broker",
          },
        });
      } else {
        await this.prisma.agentSecret.update({
          where: { id: existing.id },
          data: {
            ...(value !== undefined
              ? { valueEncrypted: crypto.encrypt(value) }
              : {}),
            ...(delivery !== undefined ? { delivery } : {}),
          },
        });
      }
    } catch (err) {
      if (prismaCode(err) === "P2002") {
        throw new ConflictError(`secret ${valid} already exists`);
      }
      if (prismaCode(err) === "P2003" || prismaCode(err) === "P2025") {
        throw new NotFoundError("agent or secret not found");
      }
      throw err;
    }
    const view = (await this.listAgentSecrets(agentId)).find(
      (s) => s.name === valid,
    );
    if (!view) throw new NotFoundError("secret not found");
    return view;
  }

  /** Deletes one of the agent's own secrets. 404 when it has none by that name. */
  async deleteAgentSecret(agentId: string, name: string): Promise<void> {
    const { count } = await this.prisma.agentSecret.deleteMany({
      where: { agentId, name },
    });
    if (count === 0) throw new NotFoundError("secret not found");
  }

  // ── Effective secrets ──────────────────────────────────────────────────────

  private async effectiveRefs(agentId: string): Promise<EffectiveSecret[]> {
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: {
        id: true,
        accountId: true,
        specialty: true,
        templateDetached: true,
      },
    });
    if (!agent) throw new NotFoundError("agent not found");
    const [own, direct, templated] = await Promise.all([
      this.prisma.agentSecret.findMany({
        where: { agentId },
        select: { id: true, name: true, delivery: true },
      }),
      this.prisma.accountSecretAttachment.findMany({
        where: { agentId, secret: { accountId: agent.accountId } },
        select: {
          id: true,
          delivery: true,
          secret: { select: { id: true, name: true } },
        },
      }),
      agent.templateDetached
        ? Promise.resolve([])
        : this.prisma.accountSecretAttachment.findMany({
            where: {
              secret: { accountId: agent.accountId },
              template: {
                accountId: agent.accountId,
                OR: [{ specialty: null }, { specialty: agent.specialty }],
              },
            },
            select: {
              id: true,
              delivery: true,
              secret: { select: { id: true, name: true } },
              template: { select: { specialty: true } },
            },
          }),
    ]);
    const ref = (a: {
      id: string;
      delivery: string;
      secret: { id: string; name: string };
    }): AttachedSecretRef => ({
      name: a.secret.name,
      secretId: a.secret.id,
      attachmentId: a.id,
      delivery: toDelivery(a.delivery),
    });
    return pickEffectiveSecrets({
      own: own.map((o) => ({ ...o, delivery: toDelivery(o.delivery) })),
      direct: direct.map(ref),
      typeTemplate: templated
        .filter((t) => t.template?.specialty !== null)
        .map(ref),
      anyTemplate: templated
        .filter((t) => t.template?.specialty === null)
        .map(ref),
    });
  }

  /** The secrets the agent receives, without values. 404 for an unknown agent. */
  async listEffectiveSecrets(agentId: string): Promise<EffectiveSecret[]> {
    return this.effectiveRefs(agentId);
  }

  /** The stored ciphertext of each effective secret still present. */
  private async ciphertexts(
    effective: readonly EffectiveSecret[],
  ): Promise<Map<EffectiveSecret, string>> {
    const ownIds = effective
      .map((e) => e.agentSecretId)
      .filter((id): id is string => !!id);
    const accountIds = effective
      .map((e) => e.secretId)
      .filter((id): id is string => !!id);
    const [ownRows, accountRows] = await Promise.all([
      this.prisma.agentSecret.findMany({
        where: { id: { in: ownIds } },
        select: { id: true, valueEncrypted: true },
      }),
      this.prisma.accountSecret.findMany({
        where: { id: { in: accountIds } },
        select: { id: true, valueEncrypted: true },
      }),
    ]);
    const cipher = new Map<string, string>();
    for (const r of ownRows) cipher.set(`agent:${r.id}`, r.valueEncrypted);
    for (const r of accountRows)
      cipher.set(`account:${r.id}`, r.valueEncrypted);
    const out = new Map<EffectiveSecret, string>();
    for (const e of effective) {
      const stored = cipher.get(
        e.agentSecretId ? `agent:${e.agentSecretId}` : `account:${e.secretId}`,
      );
      if (stored !== undefined) out.set(e, stored); // else deleted since
    }
    return out;
  }

  /**
   * The secret the agent receives under `name`, and whether it holds `value`
   * (constant time); null when it receives none. Server-side only; the caller
   * authorizes, as for matchAccountSecret().
   */
  async matchEffectiveSecret(
    agentId: string,
    name: string,
    value: string,
  ): Promise<EffectiveSecretMatch | null> {
    const crypto = this.requireCrypto();
    const stored = await this.ciphertexts(
      (await this.effectiveRefs(agentId)).filter((e) => e.name === name),
    );
    for (const [secret, ciphertext] of stored) {
      return {
        secret,
        same: secretsEqual(crypto.decrypt(ciphertext), value),
      };
    }
    return null;
  }

  /**
   * The secrets the agent receives with their decrypted values, for the
   * server-side config composition only (never an API response). 503 with no
   * key; a value that cannot be decrypted fails the call with a 500 that
   * names the store and agent only.
   */
  async resolveAgentSecrets(agentId: string): Promise<ResolvedAgentSecret[]> {
    const crypto = this.requireCrypto();
    const stored = await this.ciphertexts(await this.effectiveRefs(agentId));
    const resolved: ResolvedAgentSecret[] = [];
    for (const [e, ciphertext] of stored) {
      let value: string;
      try {
        value = crypto.decrypt(ciphertext);
      } catch (err) {
        failSecretRead(
          err instanceof SecretDecryptError
            ? err
            : new SecretDecryptError("undecryptable"),
          e.source === "agent" ? "AgentSecret" : "AccountSecret",
          agentId,
          "failed to decrypt secrets",
        );
      }
      resolved.push({ ...e, value });
    }
    return resolved;
  }

  /**
   * Like resolveAgentSecrets() for the selected secrets only, leaving out what
   * cannot be read instead of failing: nothing without a key, and no secret
   * whose value does not decrypt. Each is logged by name.
   */
  private async resolveReadable(
    agentId: string,
    select: (e: EffectiveSecret) => boolean,
  ): Promise<ResolvedAgentSecret[]> {
    const selected = (await this.effectiveRefs(agentId)).filter(select);
    if (selected.length === 0) return [];
    if (!this.crypto) {
      console.warn(
        `[secrets] ${selected.length} secret(s) of agent ${agentId} not delivered: ${STORE_UNAVAILABLE}`,
      );
      return [];
    }
    const resolved: ResolvedAgentSecret[] = [];
    for (const [e, ciphertext] of await this.ciphertexts(selected)) {
      try {
        resolved.push({ ...e, value: this.crypto.decrypt(ciphertext) });
      } catch {
        console.error(
          `[secrets] secret ${e.name} of agent ${agentId} not delivered: it could not be decrypted`,
        );
      }
    }
    return resolved;
  }

  /**
   * The effective secrets of these names, whatever their delivery, with their
   * values: for routes and headers that reference them. Server-side only.
   */
  async resolveReferencedSecrets(
    agentId: string,
    names: readonly string[],
  ): Promise<ResolvedAgentSecret[]> {
    return this.resolveReadable(agentId, (e) => names.includes(e.name));
  }

  /**
   * The effective secrets delivered as 'exposed', with their values: for the
   * config bundle env. A brokered value is not even decrypted.
   */
  async resolveExposedSecrets(agentId: string): Promise<ResolvedAgentSecret[]> {
    return this.resolveReadable(agentId, (e) => e.delivery === "exposed");
  }
}

function toAttachmentView(row: {
  id: string;
  secretId: string;
  agentId: string | null;
  templateId: string | null;
  delivery: string;
  createdAt: Date;
  updatedAt: Date;
}): AccountSecretAttachmentView {
  return { ...row, delivery: toDelivery(row.delivery) };
}
