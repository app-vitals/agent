/**
 * admin/src/agent-templates.ts
 * AgentTemplateService (ATP-1.3) — CRUD for agent templates and their items.
 *
 * A template is the default env/tool/plugin/cron set for one account and agent
 * type (specialty). A template for every type (specialty null) can no longer
 * be created: admin boot converts existing ones (agent-template-all-types.ts),
 * and one that could not be converted stays readable, editable and in use.
 * Templates are per account
 * (account-consistency-6.3): there is no deployment-wide template, and an
 * account with none of its own inherits nothing. Items are keyed by (kind,
 * key): env var name, tool pattern, plugin name or cron name.
 *
 * Authorization is part of the service so every caller shares it: a platform
 * admin ("admin" actor) manages any template; an account-scoped caller
 * ("account" actor) manages only that account's templates. A template outside
 * the actor's account reads as 404 (no existence leak); naming another
 * account in a request is 403, and an admin write naming no account is 422.
 *
 * Env values are encrypted at rest (sealTemplateItemPayload) and secret ones
 * are masked as "***" on every read; non-secret ones are returned decrypted.
 * MCP server header credentials (CFGUX-10.3) are sealed the same way and
 * always masked; a credential sent back as "***" keeps its stored value.
 * Credential route literals (CFGUX-10.5) follow the same rules.
 */

import { z } from "zod";
import type { PrismaClient } from "../prisma/client/client.ts";
import type { AccountImageService } from "./account-images.ts";
import { requireSettingAccount } from "./account-scoped-settings.ts";
import { CREDENTIAL_ROUTE_KINDS } from "./agent-credential-routes.ts";
import { MCP_TRANSPORTS } from "./agent-mcp-server-contract.ts";
import type { AgentServicesPreparer } from "./agent-services-preparer.ts";
import {
  keepCredentialRouteEnvVars,
  maskCredentialRoutePayload,
  normalizeTemplateCredentialRoute,
  sealCredentialRouteLiteralKeepingMasked,
} from "./agent-template-credential-routes.ts";
import { getTemplateField } from "./agent-template-fields.ts";
import {
  AGENT_TEMPLATE_ITEM_KINDS,
  type AgentTemplateItemKind,
  assertMarketplaceTemplateItem,
  assertTemplateEnvKeyAllowed,
  isTemplateProvisioningSettingKey,
  isTemplateSettingKey,
  openTemplateItemPayload,
  sealTemplateItemPayload,
  TEMPLATE_PROVISIONING_SETTING_KEYS,
  TEMPLATE_SETTING_KEYS,
  type TemplateItemPayload,
} from "./agent-template-items.ts";
import {
  MCP_TEMPLATE_AUTH_TYPES,
  maskMcpServerPayload,
  normalizeMcpServerTemplateItem,
  sealMcpCredentialsKeepingMasked,
} from "./agent-template-mcp-servers.ts";
import { assertTemplateMemberKey } from "./agent-template-members.ts";
import { assertTemplateRepoKey } from "./agent-template-repos.ts";
import { templateSecretRefs } from "./agent-template-secrets.ts";
import type { AgentPhaseMethodologyServiceLike } from "./api.ts";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";
import { syncTemplateSecretAttachments } from "./secret-store.ts";
import type { SpecialtyTypeResolver } from "./specialty-types.ts";
import type { TokenCrypto } from "./token-crypto.ts";

export const SECRET_MASK: string = "***";

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type TemplateActor =
  | { kind: "admin" }
  | { kind: "account"; accountId: string };

export interface TemplateItemInput {
  kind: AgentTemplateItemKind;
  key: string;
  payload?: Record<string, unknown>;
}

export interface TemplateScopeInput {
  /** Omitted = the actor's own account (account actors); required for admins (422 without). */
  accountId?: string | null;
  specialty?: string | null;
}

export interface TemplateItemView {
  kind: AgentTemplateItemKind;
  key: string;
  payload: Record<string, unknown>;
  updatedAt: Date;
  /**
   * TMK-3.2: who owns the item ("helm" = SHIPWRIGHT_TEMPLATE_SEED). Absent for
   * hand-added items. Optional so the exported shape stays additive.
   */
  managedBy?: string;
}

export interface TemplateView {
  id: string;
  /** The owning account (always set; the type stays nullable for consumers). */
  accountId: string | null;
  specialty: string | null;
  createdAt: Date;
  updatedAt: Date;
  items: TemplateItemView[];
  /**
   * CFGUX-10.5: keys of the `credentialRoute` items whose literal the write
   * that returned this view changed (never values). Set only by replace()
   * and putItem(), only when non-empty; not part of the API response.
   */
  rotated?: string[];
}

/**
 * Outcome of AgentTemplateService.applyManagedItems() (TMK-3.2). Counts are
 * summed over the templates written.
 */
export interface ManagedItemsResult {
  /** The first template written; null when none existed and none was needed. */
  templateId: string | null;
  /** Every template written, one per agent type. */
  templateIds?: string[];
  created: number;
  updated: number;
  unchanged: number;
  deleted: number;
  /** Managed items not applied because a hand-added item holds the key. */
  skipped: { kind: AgentTemplateItemKind; key: string }[];
}

/**
 * pg_advisory_xact_lock key serializing applyManagedItems() across admin
 * replicas ("TMK2" as a 32-bit integer). Constant so every replica contends
 * on the same lock.
 */
export const MANAGED_ITEMS_LOCK_KEY: number = 0x544d4b32;

/** Which agent types exist; the optional parts are absent on a bare resolver. */
export type TemplateTypeSource = Partial<
  // biome-ignore lint/plugin: the resolver's own optional views, not a contract of this module.
  Pick<SpecialtyTypeResolver, "listTypes" | "hasExtensionType">>;

/**
 * The agent types an account's templates cover: every type on offer plus any
 * an agent or template of the account names (a type no longer on offer keeps
 * its agents). Sorted.
 */
export async function templateTypesForAccount(
  db: Pick<PrismaTransactionClient, "agent" | "agentTemplate">,
  accountId: string,
  registry: TemplateTypeSource,
): Promise<string[]> {
  const agents = await db.agent.findMany({
    where: { accountId },
    select: { specialty: true },
    distinct: ["specialty"],
  });
  const templates = await db.agentTemplate.findMany({
    where: { accountId, specialty: { not: null } },
    select: { specialty: true },
  });
  return [
    ...new Set([
      ...(registry.listTypes?.() ?? []).map((t) => t.name),
      ...[...agents, ...templates].flatMap((r) =>
        r.specialty === null ? [] : [r.specialty],
      ),
    ]),
  ].sort((a, b) => a.localeCompare(b));
}

/** Deep JSON equality that ignores object key order (jsonb reorders keys). */
function sameJson(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, x]) => x !== undefined)
          .sort(([x], [y]) => x.localeCompare(y))
          .map(([k, x]) => [k, canon(x)]),
      );
    }
    return v;
  };
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

// ─── Per-kind payload shapes ──────────────────────────────────────────────────

const nonEmpty = z.string().trim().min(1);

const PAYLOAD_SCHEMAS = {
  env: z.object({ value: z.string(), secret: z.boolean().optional() }),
  tool: z.object({ enabled: z.boolean().optional() }),
  plugin: z.object({
    version: z.string().nullable().optional(),
    enabled: z.boolean().optional(),
  }),
  cron: z.object({
    schedule: nonEmpty,
    prompt: nonEmpty,
    channel: z.string().nullable().optional(),
    user: z.string().nullable().optional(),
    silent: z.boolean().optional(),
    enabled: z.boolean().optional(),
    preCheck: z.string().nullable().optional(),
  }),
  marketplace: z.object({
    source: z.string(),
    ref: z.string().nullable().optional(),
  }),
  // The value's type depends on the key: checked against the field registry (or
  // boolean for a provisioning key) in validateTemplateItem.
  setting: z
    .object({
      value: z.custom<unknown>((v) => v !== undefined, "value is required"),
    })
    .strict(),
  phaseMethodology: z.object({ subagentType: z.string().min(1) }).strict(),
  repo: z.object({}).strict(),
  member: z.object({}).strict(),
  // CFGUX-10.3: shape only; the rules are the agent API's, applied by
  // normalizeMcpServerTemplateItem below.
  mcpServer: z
    .object({
      transport: z.enum(MCP_TRANSPORTS),
      command: z.string().nullable().optional(),
      args: z.array(z.string()).optional(),
      url: z.string().nullable().optional(),
      toolAllowlist: z.array(z.string()).optional(),
      authType: z.enum(MCP_TEMPLATE_AUTH_TYPES).optional(),
      enabled: z.boolean().optional(),
      credentials: z.record(z.string(), z.string()).optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
      secretHeaders: z.record(z.string(), z.unknown()).optional(),
      secretScope: z.string().optional(),
    })
    .strict(),
  // CFGUX-10.5: shape only; the rules are the agent API's, applied by
  // normalizeCredentialRouteTemplateItem below. No zod message echoes a value.
  credentialRoute: z
    .object({
      kind: z.enum(CREDENTIAL_ROUTE_KINDS),
      upstream: z.string(),
      policy: z.record(z.string(), z.unknown()),
      enabled: z.boolean().optional(),
      credentialSource: z.string().optional(),
      credentialValue: z.string().optional(),
      secretScope: z.string().optional(),
      urlEnvVar: z.string().nullable().optional(),
      tokenEnvVar: z.string().nullable().optional(),
    })
    .strict(),
} satisfies Record<AgentTemplateItemKind, z.ZodType>;

/** Validates one item and returns its normalized (still plaintext) payload. */
export function normalizeTemplateItem(
  item: TemplateItemInput,
  phaseMethodology?: Pick<AgentPhaseMethodologyServiceLike, "validate">,
): TemplateItemInput & { payload: Record<string, unknown> } {
  if (!AGENT_TEMPLATE_ITEM_KINDS.includes(item.kind)) {
    throw new UnprocessableEntityError(`unknown item kind ${item.kind}`);
  }
  const key =
    item.kind === "member" ? item.key.trim().toLowerCase() : item.key.trim();
  if (key === "") {
    throw new UnprocessableEntityError(
      item.kind === "cron"
        ? "cron template items need a stable name key"
        : `${item.kind} template items need a key`,
    );
  }
  if (item.kind === "env") {
    if (!ENV_KEY.test(key)) {
      throw new UnprocessableEntityError(
        `env key ${key} must be a valid environment variable name`,
      );
    }
    assertTemplateEnvKeyAllowed(key);
  }
  if (
    item.kind === "setting" &&
    !isTemplateSettingKey(key) &&
    !isTemplateProvisioningSettingKey(key)
  ) {
    throw new UnprocessableEntityError(
      `unknown setting ${key}; allowed: ${[
        ...TEMPLATE_SETTING_KEYS,
        ...TEMPLATE_PROVISIONING_SETTING_KEYS,
      ].join(", ")}`,
    );
  }
  const defaults = item.kind === "tool" ? {} : undefined;
  const parsed = PAYLOAD_SCHEMAS[item.kind].safeParse(
    item.payload ?? defaults ?? {},
  );
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "payload"}: ${i.message}`)
      .join(", ");
    throw new UnprocessableEntityError(
      `invalid ${item.kind} item ${key}: ${detail}`,
    );
  }
  if (item.kind === "setting") {
    const value = (parsed.data as { value: unknown }).value;
    const field = getTemplateField(key);
    const valid = field
      ? field.parse(value) !== undefined
      : typeof value === "boolean";
    if (!valid) {
      throw new UnprocessableEntityError(
        `invalid setting ${key}: value must be a valid ${field?.type ?? "boolean"}`,
      );
    }
  }
  if (item.kind === "mcpServer") {
    return {
      kind: item.kind,
      key,
      payload: { ...normalizeMcpServerTemplateItem(key, parsed.data) },
    };
  }
  if (item.kind === "credentialRoute") {
    return {
      kind: item.kind,
      key,
      payload: { ...normalizeTemplateCredentialRoute(key, parsed.data) },
    };
  }
  if (item.kind === "repo") assertTemplateRepoKey(key);
  if (item.kind === "member") assertTemplateMemberKey(key);
  if (item.kind === "marketplace") {
    assertMarketplaceTemplateItem(
      key,
      parsed.data as { source: string; ref?: string | null },
    );
  }
  if (item.kind === "phaseMethodology" && phaseMethodology?.validate) {
    try {
      phaseMethodology.validate(
        key,
        (parsed.data as { subagentType: string }).subagentType,
      );
    } catch (err) {
      throw new UnprocessableEntityError(
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return { kind: item.kind, key, payload: parsed.data };
}

/**
 * CFGUX-8.5: throws UnprocessableEntityError (422) unless every `imageId`
 * setting among `items` names an image of `accountId`. A foreign, unknown or
 * deleted id is the same 422; with no image service wired, an image cannot be
 * templated at all.
 */
export async function assertTemplateImagesInAccount(
  items: readonly { kind: string; key: string; payload: unknown }[],
  accountId: string,
  images: Pick<AccountImageService, "get"> | undefined,
): Promise<void> {
  for (const item of items) {
    if (item.kind !== "setting" || item.key !== "imageId") continue;
    const id = (item.payload as { value?: unknown }).value;
    if (typeof id !== "string") continue;
    if (!images) {
      throw new UnprocessableEntityError(
        "image templates are not configured on this deployment",
      );
    }
    const found = await images.get(accountId, id).then(
      () => true,
      (err: unknown) => {
        if (err instanceof NotFoundError) return false;
        throw err;
      },
    );
    if (!found) {
      throw new UnprocessableEntityError(
        "imageId must name an image of the template's account",
      );
    }
  }
}

/**
 * CFGUX-8.6: throws UnprocessableEntityError (422) unless every `services`
 * setting among `items` parses and passes the account allowlist, through the
 * same preparer the agent API uses. With no preparer wired, services cannot be
 * templated at all.
 */
export async function assertTemplateServicesAllowed(
  items: readonly { kind: string; key: string; payload: unknown }[],
  accountId: string,
  services: Pick<AgentServicesPreparer, "prepare"> | undefined,
): Promise<void> {
  for (const item of items) {
    if (item.kind !== "setting" || item.key !== "services") continue;
    const text = (item.payload as { value?: unknown }).value;
    if (typeof text !== "string") continue;
    if (!services) {
      throw new UnprocessableEntityError(
        "services templates are not configured on this deployment",
      );
    }
    const prepared = await services.prepare(accountId, text);
    if (!prepared.ok)
      throw new UnprocessableEntityError(prepared.rejection.error);
  }
}

/** The shared account secret names these items reference. */
function sharedSecretNames(
  items: readonly { kind: string; payload: unknown }[],
): string[] {
  return items.flatMap((item) =>
    templateSecretRefs(item.kind, item.payload)
      .filter((ref) => ref.scope === "shared")
      .map((ref) => ref.name),
  );
}

// ─── Service ──────────────────────────────────────────────────────────────────

type TemplateRow = {
  id: string;
  accountId: string;
  specialty: string | null;
  createdAt: Date;
  updatedAt: Date;
  items: {
    id: string;
    kind: string;
    key: string;
    payload: unknown;
    updatedAt: Date;
    managedBy?: string | null;
  }[];
};

export class AgentTemplateService {
  constructor(
    private prisma: PrismaClient,
    private crypto: TokenCrypto,
    private specialtyRegistry: Pick<SpecialtyTypeResolver, "tryGetType"> &
      TemplateTypeSource,
    /**
     * ATP-2.2: applies a template write to the agents that follow it. Optional
     * (additive); absent means template writes are not propagated.
     */
    private fanOut?: {
      reconcileScope(scope: {
        accountId: string | null;
        specialty: string | null;
      }): Promise<unknown>;
    },
    /**
     * Optional (additive): the extension's phase-methodology port, used to
     * validate phaseMethodology items. Absent means they are accepted.
     */
    private phaseMethodology?: Pick<
      AgentPhaseMethodologyServiceLike,
      "validate"
    >,
    /**
     * CFGUX-8.5: resolves an account image so a template can only carry an
     * image of its own account. Optional (additive); absent means an image
     * setting is rejected.
     */
    private accountImages?: Pick<AccountImageService, "get">,
    /**
     * CFGUX-8.6: the agent API's services preparer, so a template can only
     * carry services that parse and pass its account's allowlist. Optional
     * (additive); absent means a services setting is rejected.
     */
    private servicesPreparer?: Pick<AgentServicesPreparer, "prepare">,
  ) {}

  /** Best-effort fan-out: the template write already committed. */
  private async propagate(scope: {
    accountId: string | null;
    specialty: string | null;
  }): Promise<void> {
    if (!this.fanOut) return;
    try {
      await this.fanOut.reconcileScope(scope);
    } catch (err) {
      console.error(
        "template fan-out failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private toView(row: TemplateRow): TemplateView {
    const items = [...row.items]
      .sort((a, b) =>
        a.kind === b.kind
          ? a.key.localeCompare(b.key)
          : a.kind.localeCompare(b.kind),
      )
      .map((it): TemplateItemView => {
        const kind = it.kind as AgentTemplateItemKind;
        const stored = (it.payload ?? {}) as TemplateItemPayload;
        let payload: Record<string, unknown>;
        if (kind === "env" && stored.secret === true) {
          payload = { ...stored, value: SECRET_MASK };
        } else if (kind === "mcpServer") {
          // CFGUX-10.3: credential values are never decrypted for a read.
          payload = maskMcpServerPayload(stored);
        } else if (kind === "credentialRoute") {
          // CFGUX-10.5: the literal is never decrypted for a read.
          payload = maskCredentialRoutePayload(stored);
        } else {
          payload = openTemplateItemPayload(kind, stored, this.crypto);
        }
        return {
          kind,
          key: it.key,
          payload,
          updatedAt: it.updatedAt,
          ...(it.managedBy ? { managedBy: it.managedBy } : {}),
        };
      });
    return {
      id: row.id,
      accountId: row.accountId,
      specialty: row.specialty,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      items,
    };
  }

  /** The decrypted value, or undefined when it does not decrypt. */
  private tryOpen(sealed: string): string | undefined {
    try {
      return this.crypto.decrypt(sealed);
    } catch {
      return undefined;
    }
  }

  /** Throws 404 unless the actor may see `template`. */
  private assertVisible(
    actor: TemplateActor,
    template: { id: string; accountId: string | null },
  ): void {
    if (actor.kind === "account" && template.accountId !== actor.accountId) {
      throw new NotFoundError(`template ${template.id} not found`);
    }
  }

  private async load(actor: TemplateActor, id: string): Promise<TemplateRow> {
    const row = await this.prisma.agentTemplate.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!row) throw new NotFoundError(`template ${id} not found`);
    this.assertVisible(actor, row);
    return row;
  }

  private async assertAccountExists(accountId: string): Promise<void> {
    const account = await this.prisma.account.findUnique({
      where: { id: accountId },
      select: { id: true },
    });
    if (!account) {
      throw new UnprocessableEntityError(`account ${accountId} not found`);
    }
  }

  /**
   * A new template needs a known agent type (built in or from an extension).
   * One that exists stays editable, also when its type is no longer known.
   */
  private assertCreatable(specialty: string | null): void {
    if (specialty === null) {
      throw new UnprocessableEntityError(
        "a template needs an agent type: templates for all types can no longer be created",
      );
    }
    if (
      !this.specialtyRegistry.tryGetType(specialty) &&
      !this.specialtyRegistry.hasExtensionType?.(specialty)
    ) {
      throw new UnprocessableEntityError(`unknown specialty ${specialty}`);
    }
  }

  /**
   * The payload to store for `item`. A secret env item sent as the mask keeps
   * `prior` (the stored payload of the same key); with nothing to keep it is a
   * 422.
   */
  private seal(
    item: TemplateItemInput & { payload: Record<string, unknown> },
    prior: unknown,
    rotated?: string[],
  ): TemplateItemPayload {
    if (
      item.kind === "credentialRoute" &&
      item.payload.credentialValue === undefined
    ) {
      // A secret reference: names only, nothing to seal or keep.
      return keepCredentialRouteEnvVars(
        item.key,
        item.payload,
        prior,
      ) as TemplateItemPayload;
    }
    if (item.kind === "credentialRoute") {
      // CFGUX-10.5: the literal sent as the mask keeps its stored value; a
      // different literal over a stored one is a rotation (reported by key).
      const value = item.payload.credentialValue as string;
      const sealed = sealCredentialRouteLiteralKeepingMasked(
        item.key,
        value,
        prior,
        this.crypto,
      );
      const before =
        prior && typeof prior === "object" && !Array.isArray(prior)
          ? (prior as Record<string, unknown>).credentialValue
          : undefined;
      if (
        rotated &&
        typeof before === "string" &&
        sealed !== before &&
        this.tryOpen(before) !== value
      ) {
        rotated.push(item.key);
      }
      return {
        ...keepCredentialRouteEnvVars(item.key, item.payload, prior),
        credentialValue: sealed,
      } as TemplateItemPayload;
    }
    if (
      item.kind === "env" &&
      item.payload.secret === true &&
      item.payload.value === SECRET_MASK
    ) {
      const kept = prior as TemplateItemPayload | undefined;
      if (kept?.secret !== true) {
        throw new UnprocessableEntityError(
          `env ${item.key}: "${SECRET_MASK}" is the mask for an existing secret; send the real value`,
        );
      }
      return kept;
    }
    if (item.kind === "mcpServer") {
      // CFGUX-10.3: a credential sent as the mask keeps its stored value.
      const { credentials, ...rest } = item.payload as {
        credentials?: Record<string, string>;
      };
      if (credentials === undefined) return rest as TemplateItemPayload;
      return {
        ...rest,
        credentials: sealMcpCredentialsKeepingMasked(
          item.key,
          credentials,
          prior,
          this.crypto,
        ),
      } as TemplateItemPayload;
    }
    return sealTemplateItemPayload(
      item.kind,
      item.payload as TemplateItemPayload,
      this.crypto,
    );
  }

  /** Attachments for one item write (syncTemplateSecretAttachments). */
  private async syncAttachments(
    tx: PrismaTransactionClient,
    template: { id: string; accountId: string },
    written: readonly { kind: string; payload: unknown }[],
  ): Promise<void> {
    const items = await tx.agentTemplateItem.findMany({
      where: { templateId: template.id },
      select: { kind: true, payload: true },
    });
    await syncTemplateSecretAttachments(tx, {
      accountId: template.accountId,
      templateId: template.id,
      referenced: sharedSecretNames(items),
      written: sharedSecretNames(written),
    });
  }

  /**
   * List templates. An account actor sees only its own account's templates
   * (naming another account is 403); an admin sees all, optionally narrowed.
   */
  async list(
    actor: TemplateActor,
    filter: { accountId?: string; specialty?: string } = {},
  ): Promise<TemplateView[]> {
    if (
      actor.kind === "account" &&
      filter.accountId !== undefined &&
      filter.accountId !== actor.accountId
    ) {
      throw new ForbiddenError("cannot access another account's templates");
    }
    const accountId =
      actor.kind === "account" ? actor.accountId : filter.accountId;
    const rows = await this.prisma.agentTemplate.findMany({
      where: {
        ...(accountId !== undefined ? { accountId } : {}),
        ...(filter.specialty !== undefined
          ? { specialty: filter.specialty }
          : {}),
      },
      include: { items: true },
      orderBy: { createdAt: "asc" },
    });
    return rows.map((r) => this.toView(r));
  }

  async get(actor: TemplateActor, id: string): Promise<TemplateView> {
    return this.toView(await this.load(actor, id));
  }

  /**
   * Create the template for the scope, or replace the items of the existing
   * one. A scope with no agent type is a 422 unless its template exists. A secret env item sent with the mask "***" keeps the stored value of
   * the same key (so a GET → edit → PUT round trip does not need the secret).
   */
  async replace(
    actor: TemplateActor,
    scopeInput: TemplateScopeInput,
    itemsInput: TemplateItemInput[],
  ): Promise<{ template: TemplateView; created: boolean }> {
    let accountId: string;
    if (actor.kind === "account") {
      if (
        scopeInput.accountId !== undefined &&
        scopeInput.accountId !== actor.accountId
      ) {
        throw new ForbiddenError("cannot manage another account's templates");
      }
      accountId = actor.accountId;
    } else {
      accountId = requireSettingAccount(
        scopeInput.accountId,
        "An agent template",
      );
    }
    const specialty = scopeInput.specialty ?? null;

    const seen = new Set<string>();
    const items = itemsInput.map((raw) => {
      const item = normalizeTemplateItem(raw, this.phaseMethodology);
      const id = `${item.kind}:${item.key}`;
      if (seen.has(id)) {
        throw new UnprocessableEntityError(
          `duplicate ${item.kind} item key ${item.key}`,
        );
      }
      seen.add(id);
      return item;
    });

    await this.assertAccountExists(accountId);
    await assertTemplateImagesInAccount(items, accountId, this.accountImages);
    await assertTemplateServicesAllowed(
      items,
      accountId,
      this.servicesPreparer,
    );

    let outcome: { template: TemplateView; created: boolean };
    const rotated: string[] = [];
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.agentTemplate.findFirst({
          where: { accountId, specialty },
          include: { items: true },
        });
        if (!existing) this.assertCreatable(specialty);
        const stored = new Map(
          (existing?.items ?? []).map((it) => [`${it.kind}:${it.key}`, it]),
        );
        // A replaced item keeps its owner (TMK-3.2): an edited seeded item
        // keeps its badge and is overwritten again on the next admin boot.
        const data = items.map((item) => {
          const prior = stored.get(`${item.kind}:${item.key}`);
          return {
            kind: item.kind,
            key: item.key,
            payload: this.seal(item, prior?.payload, rotated),
            managedBy: prior?.managedBy ?? null,
          };
        });

        const templateId = existing
          ? existing.id
          : (await tx.agentTemplate.create({ data: { accountId, specialty } }))
              .id;
        if (existing) {
          await tx.agentTemplateItem.deleteMany({ where: { templateId } });
          await tx.agentTemplate.update({
            where: { id: templateId },
            data: { updatedAt: new Date() },
          });
        }
        if (data.length > 0) {
          await tx.agentTemplateItem.createMany({
            data: data.map((d) => ({ ...d, templateId })),
          });
        }
        const row = await tx.agentTemplate.findUniqueOrThrow({
          where: { id: templateId },
          include: { items: true },
        });
        await this.syncAttachments(tx, { id: templateId, accountId }, items);
        return { template: this.toView(row), created: !existing };
      });
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") {
        throw new ConflictError(
          "a template for this scope was created concurrently; retry",
        );
      }
      throw err;
    }
    await this.propagate({ accountId, specialty });
    if (rotated.length > 0) {
      return { ...outcome, template: { ...outcome.template, rotated } };
    }
    return outcome;
  }

  /** Add or replace one item of a template. */
  async putItem(
    actor: TemplateActor,
    templateId: string,
    input: TemplateItemInput,
  ): Promise<TemplateView> {
    const existing = await this.load(actor, templateId);
    const item = normalizeTemplateItem(input, this.phaseMethodology);
    await assertTemplateImagesInAccount(
      [item],
      existing.accountId,
      this.accountImages,
    );
    await assertTemplateServicesAllowed(
      [item],
      existing.accountId,
      this.servicesPreparer,
    );
    const prior = existing.items.find(
      (it) => it.kind === item.kind && it.key === item.key,
    );
    const rotated: string[] = [];
    const payload = this.seal(item, prior?.payload, rotated);
    await this.prisma.$transaction(async (tx) => {
      await tx.agentTemplateItem.upsert({
        where: {
          templateId_kind_key: {
            templateId,
            kind: item.kind,
            key: item.key,
          },
        },
        create: { templateId, kind: item.kind, key: item.key, payload },
        update: { payload },
      });
      await tx.agentTemplate.update({
        where: { id: templateId },
        data: { updatedAt: new Date() },
      });
      await this.syncAttachments(tx, existing, [item]);
    });
    await this.propagate(existing);
    const view = await this.get(actor, templateId);
    return rotated.length > 0 ? { ...view, rotated } : view;
  }

  /** Remove one item; 404 when the template or the item does not exist. */
  async deleteItem(
    actor: TemplateActor,
    templateId: string,
    kind: AgentTemplateItemKind,
    key: string,
  ): Promise<void> {
    const existing = await this.load(actor, templateId);
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.agentTemplateItem.deleteMany({
        where: { templateId, kind, key },
      });
      if (count === 0) {
        throw new NotFoundError(`${kind} item ${key} not found`);
      }
      await tx.agentTemplate.update({
        where: { id: templateId },
        data: { updatedAt: new Date() },
      });
      await this.syncAttachments(tx, existing, []);
    });
    await this.propagate(existing);
  }

  /**
   * TMK-3.2: make each of `accountId`'s per-type templates hold exactly
   * `itemsInput` among the items `managedBy` owns for `kinds`, creating the
   * missing templates (templateTypesForAccount(); none when there is nothing
   * to add). While the account still has an unconverted all-types template the
   * items go there instead, so its hand-added items keep winning. The account
   * must exist (422 otherwise); the template seed passes the bootstrap account
   * (template-seed.ts). In one transaction under a constant advisory lock, so
   * concurrent admin replicas serialize and end with one copy of each item.
   * In each template:
   *
   * - each item is created, or updated in place, with `managedBy`;
   * - items owned by `managedBy` of a listed kind that are not in
   *   `itemsInput` are deleted;
   * - hand-added items (`managedBy` null) are never touched; a managed item
   *   whose key a hand-added item already holds is reported in `skipped`.
   *
   * Items go through normalizeTemplateItem() (the same validation as the API)
   * before anything is written. The fan-out to agents runs after commit,
   * whether or not this pass changed rows, so a boot also repairs a fan-out
   * an earlier boot did not finish.
   */
  async applyManagedItems(
    managedBy: string,
    kinds: readonly AgentTemplateItemKind[],
    itemsInput: TemplateItemInput[],
    accountId: string,
  ): Promise<ManagedItemsResult> {
    const seen = new Set<string>();
    const items = itemsInput.map((raw) => {
      const item = normalizeTemplateItem(raw, this.phaseMethodology);
      if (!kinds.includes(item.kind)) {
        throw new UnprocessableEntityError(
          `${item.kind} item ${item.key} is not a managed kind`,
        );
      }
      const id = `${item.kind}:${item.key}`;
      if (seen.has(id)) {
        throw new UnprocessableEntityError(
          `duplicate ${item.kind} item key ${item.key}`,
        );
      }
      seen.add(id);
      return item;
    });

    await this.assertAccountExists(accountId);
    await assertTemplateImagesInAccount(items, accountId, this.accountImages);
    await assertTemplateServicesAllowed(
      items,
      accountId,
      this.servicesPreparer,
    );
    const result = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(${MANAGED_ITEMS_LOCK_KEY}::bigint)::text`;
        const existing = await tx.agentTemplate.findMany({
          where: { accountId },
          include: { items: true },
        });
        const bySpecialty = new Map(existing.map((t) => [t.specialty, t]));
        const specialties = bySpecialty.has(null)
          ? [null]
          : items.length === 0
            ? [...bySpecialty.keys()]
            : await templateTypesForAccount(
                tx,
                accountId,
                this.specialtyRegistry,
              );
        const templateIds: string[] = [];
        const out: ManagedItemsResult = {
          templateId: null,
          templateIds,
          created: 0,
          updated: 0,
          unchanged: 0,
          deleted: 0,
          skipped: [],
        };
        for (const specialty of specialties) {
          templateIds.push(
            await this.applyManagedToTemplate(
              tx,
              { managedBy, kinds, items, accountId, specialty },
              bySpecialty.get(specialty),
              out,
            ),
          );
        }
        out.templateId = templateIds[0] ?? null;
        return out;
      },
      { timeout: 30_000, maxWait: 30_000 },
    );
    if (result.templateId !== null) {
      await this.propagate({ accountId, specialty: null });
    }
    return result;
  }

  /** One template's share of applyManagedItems(); adds its counts to `out`. */
  private async applyManagedToTemplate(
    tx: PrismaTransactionClient,
    want: {
      managedBy: string;
      kinds: readonly AgentTemplateItemKind[];
      items: readonly (TemplateItemInput & {
        payload: Record<string, unknown>;
      })[];
      accountId: string;
      specialty: string | null;
    },
    existing: TemplateRow | undefined,
    out: ManagedItemsResult,
  ): Promise<string> {
    const { managedBy, kinds, items, accountId, specialty } = want;
    const templateId =
      existing?.id ??
      (await tx.agentTemplate.create({ data: { accountId, specialty } })).id;
    const stored = new Map(
      (existing?.items ?? []).map((it) => [`${it.kind}:${it.key}`, it]),
    );
    let changed = false;
    for (const item of items) {
      const prior = stored.get(`${item.kind}:${item.key}`);
      if (prior && !prior.managedBy) {
        if (
          !out.skipped.some((s) => s.kind === item.kind && s.key === item.key)
        ) {
          out.skipped.push({ kind: item.kind, key: item.key });
        }
        continue;
      }
      const payload = this.seal(item, prior?.payload);
      if (!prior) {
        await tx.agentTemplateItem.create({
          data: {
            templateId,
            kind: item.kind,
            key: item.key,
            payload,
            managedBy,
          },
        });
        out.created++;
        changed = true;
      } else if (
        prior.managedBy === managedBy &&
        sameJson(prior.payload, payload)
      ) {
        out.unchanged++;
      } else {
        await tx.agentTemplateItem.update({
          where: { id: prior.id },
          data: { payload, managedBy },
        });
        out.updated++;
        changed = true;
      }
    }

    const wanted = new Set(items.map((i) => `${i.kind}:${i.key}`));
    const stale = (existing?.items ?? []).filter(
      (it) =>
        it.managedBy === managedBy &&
        (kinds as readonly string[]).includes(it.kind) &&
        !wanted.has(`${it.kind}:${it.key}`),
    );
    if (stale.length > 0) {
      await tx.agentTemplateItem.deleteMany({
        where: { id: { in: stale.map((it) => it.id) } },
      });
      out.deleted += stale.length;
      changed = true;
    }
    if (existing && changed) {
      await tx.agentTemplate.update({
        where: { id: templateId },
        data: { updatedAt: new Date() },
      });
    }
    return templateId;
  }

  /** Delete a template and (by cascade) its items. */
  async delete(actor: TemplateActor, id: string): Promise<void> {
    const existing = await this.load(actor, id);
    await this.prisma.agentTemplate.delete({ where: { id } });
    await this.propagate(existing);
  }
}
