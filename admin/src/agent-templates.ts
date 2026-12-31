/**
 * admin/src/agent-templates.ts
 * AgentTemplateService (ATP-1.3) — CRUD for agent templates and their items.
 *
 * A template is the default env/tool/plugin/cron set for one account and agent
 * type (specialty). A template always names a type: admin boot converts the
 * ones earlier releases stored for every type (agent-template-all-types.ts).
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

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import { z } from "zod";
import type { PrismaClient } from "../prisma/client/client.ts";
import type { AccountImageService } from "./account-images.ts";
import { requireSettingAccount } from "./account-scoped-settings.ts";
import {
  CREDENTIAL_ROUTE_KINDS,
  refuseNewLiteralCredential,
} from "./agent-credential-routes.ts";
import { isCredentialLikeKey } from "./agent-envs.ts";
import { MCP_TRANSPORTS } from "./agent-mcp-server-contract.ts";
import type { AgentServicesPreparer } from "./agent-services-preparer.ts";
import { SLACK_APP_SECRET_ENV_NAMES } from "./agent-slack-app.ts";
import {
  assertOneTemplateNpmRoute,
  keepCredentialRouteEnvVars,
  maskCredentialRoutePayload,
  normalizeTemplateCredentialRoute,
  sealCredentialRouteLiteralKeepingMasked,
  templateGoogleServiceAccount,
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
import {
  assertGoogleServiceAccountAllowed,
  type GoogleServiceAccountTokens,
} from "./google-service-account-tokens.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";
import { envStaysReason, stripAuthScheme } from "./secret-moves.ts";
import { SECRET_SOURCE_PREFIX } from "./secret-references.ts";
import {
  type SecretStoreService,
  syncTemplateSecretAttachments,
  validateSecretName,
  validateSecretValue,
} from "./secret-store.ts";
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
      scopes: z.array(z.string()).optional(),
      publicUpstream: z.string().nullable().optional(),
    })
    .strict(),
} satisfies Record<AgentTemplateItemKind, z.ZodType>;

export interface NormalizeTemplateItemOptions {
  /**
   * Skip the refused-env-key check. Only for a caller that then accepts such
   * a key solely when the item is stored already and sent unchanged.
   */
  allowDeniedEnvKey?: boolean;
}

/** Validates one item and returns its normalized (still plaintext) payload. */
export function normalizeTemplateItem(
  item: TemplateItemInput,
  phaseMethodology?: Pick<AgentPhaseMethodologyServiceLike, "validate">,
  options: NormalizeTemplateItemOptions = {},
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
    if (!options.allowDeniedEnvKey) assertTemplateEnvKeyAllowed(key);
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
      throw new UnprocessableEntityError(errorMessage(err));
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

/** The item kinds that can store a credential. */
export type TemplateSecretMoveKind = "env" | "credentialRoute" | "mcpServer";

/** One credential a template item stores. Names only, never a value. */
export interface TemplateSecretMoveItem {
  kind: TemplateSecretMoveKind;
  key: string;
  /** MCP servers: the credential (header) name. */
  header?: string;
  /** Routes and MCP servers: where the credential is sent. */
  upstream?: string;
  state: "to_move" | "stays";
  reason?: string;
  /** Env items: marked secret, or named like a credential. */
  credentialLike?: boolean;
}

export interface TemplateSecretMoveInput {
  kind: TemplateSecretMoveKind;
  key: string;
  header?: string;
  /** The account secret to use; an env item's is the variable's name. */
  secretName?: string;
  /** MCP headers: an auth scheme to keep out of the secret. */
  scheme?: string;
}

export interface TemplateSecretMoveResult {
  kind: TemplateSecretMoveKind;
  key: string;
  header?: string;
  secretName: string;
  /** The account secret already held this value. */
  reused: boolean;
}

/** The slice of SecretStoreService a template move uses. */
// biome-ignore lint/plugin: a slice of one service's methods; listing their signatures again would drift.
export type TemplateSecretMoveStore = Pick<
  SecretStoreService,
  | "matchAccountSecret"
  | "matchEffectiveSecret"
  | "createAccountSecret"
  | "deleteAccountSecret"
>;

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
  private secretStore?: TemplateSecretMoveStore;
  private googleTokens?: Pick<GoogleServiceAccountTokens, "isAllowed">;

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
      console.error("template fan-out failed:", errorMessage(err));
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
        // A Slack app secret stored by an older release is masked whatever
        // its flag says.
        if (
          kind === "env" &&
          (stored.secret === true ||
            SLACK_APP_SECRET_ENV_NAMES.includes(it.key))
        ) {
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
  private assertCreatable(specialty: string): void {
    if (
      !this.specialtyRegistry.tryGetType(specialty) &&
      !this.specialtyRegistry.hasExtensionType?.(specialty)
    ) {
      throw new UnprocessableEntityError(`unknown specialty ${specialty}`);
    }
  }

  /**
   * 422 for an env item under a refused key, unless it is the stored item sent
   * unchanged (a secret one possibly as the mask): a template that held such a
   * key before it was refused must still be savable.
   */
  private assertEnvItemAllowed(
    item: TemplateItemInput & { payload: Record<string, unknown> },
    prior: unknown,
  ): void {
    if (item.kind !== "env") return;
    if (prior !== undefined) {
      const stored = openTemplateItemPayload(
        "env",
        prior as TemplateItemPayload,
        this.crypto,
      ) as { value?: unknown; secret?: unknown };
      const secret = stored.secret === true;
      if (
        (item.payload.secret === true) === secret &&
        (item.payload.value === stored.value ||
          (secret && item.payload.value === SECRET_MASK))
      ) {
        return;
      }
    }
    assertTemplateEnvKeyAllowed(item.key);
  }

  /** 422 for a credential route naming a Google account not in the allowlist. */
  private assertRouteAccountAllowed(
    item: TemplateItemInput & { payload: Record<string, unknown> },
  ): void {
    if (item.kind !== "credentialRoute") return;
    const email = templateGoogleServiceAccount(item.payload);
    if (email === null) return;
    assertGoogleServiceAccountAllowed(this.googleTokens, item.key, email);
  }

  /**
   * 422 for a credential route literal, unless it is the stored one sent
   * unchanged or as the mask: a template that holds one must still be savable.
   */
  private assertRouteLiteralAllowed(
    item: TemplateItemInput & { payload: Record<string, unknown> },
    prior: unknown,
  ): void {
    if (item.kind !== "credentialRoute") return;
    const value = item.payload.credentialValue;
    if (value === undefined) return;
    const stored = (prior as Record<string, unknown> | null | undefined)
      ?.credentialValue;
    if (
      typeof stored === "string" &&
      (value === SECRET_MASK || value === this.tryOpen(stored))
    ) {
      return;
    }
    refuseNewLiteralCredential(item.key, "/templates/{id}/secret-moves");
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
      // A secret or Google account reference: nothing to seal or keep.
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
   * one. A scope with no agent type is a 422. A secret env item sent with the
   * mask "***" keeps the stored value of the same key (so a GET → edit → PUT
   * round trip does not need the secret).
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
    if (specialty === null) {
      throw new UnprocessableEntityError("a template needs an agent type");
    }

    const seen = new Set<string>();
    const items = itemsInput.map((raw) => {
      const item = normalizeTemplateItem(raw, this.phaseMethodology, {
        allowDeniedEnvKey: true,
      });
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
    assertOneTemplateNpmRoute(items);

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
          this.assertEnvItemAllowed(item, prior?.payload);
          this.assertRouteLiteralAllowed(item, prior?.payload);
          this.assertRouteAccountAllowed(item);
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

  /**
   * Wires the allowlist of Google service accounts a credential route may
   * name. Absent: no item may name one.
   */
  setGoogleServiceAccounts(
    tokens: Pick<GoogleServiceAccountTokens, "isAllowed">,
  ): void {
    this.googleTokens = tokens;
  }

  /** Wires the secret store a template credential can be moved into. */
  setSecretStore(store: TemplateSecretMoveStore): void {
    this.secretStore = store;
  }

  /** The credentials the template's items store. Never a value. */
  async secretMoveInventory(
    actor: TemplateActor,
    templateId: string,
  ): Promise<TemplateSecretMoveItem[]> {
    const row = await this.load(actor, templateId);
    const items: TemplateSecretMoveItem[] = [];
    for (const it of [...row.items].sort((a, b) =>
      `${a.kind}:${a.key}`.localeCompare(`${b.kind}:${b.key}`),
    )) {
      const payload = (it.payload ?? {}) as Record<string, unknown>;
      const upstream = payload.upstream ?? payload.url;
      const sentTo = typeof upstream === "string" ? { upstream } : {};
      // The seed rewrites its items at boot, which would undo a move.
      const seeded = it.managedBy
        ? "Set by the platform seed, which would add it back."
        : null;
      if (it.kind === "env") {
        const reason = seeded ?? envStaysReason(it.key);
        items.push({
          kind: "env",
          key: it.key,
          credentialLike:
            payload.secret === true || isCredentialLikeKey(it.key),
          ...(reason ? { state: "stays", reason } : { state: "to_move" }),
        });
      } else if (
        it.kind === "credentialRoute" &&
        typeof payload.credentialValue === "string"
      ) {
        items.push({
          kind: "credentialRoute",
          key: it.key,
          ...sentTo,
          ...(seeded
            ? { state: "stays", reason: seeded }
            : { state: "to_move" }),
        });
      } else if (it.kind === "mcpServer") {
        for (const header of Object.keys(
          (payload.credentials ?? {}) as Record<string, unknown>,
        )) {
          const base = {
            kind: "mcpServer" as const,
            key: it.key,
            header,
            ...sentTo,
          };
          const reason =
            seeded ??
            (payload.transport !== "http"
              ? "A stdio server's env cannot reference a secret."
              : payload.secretScope === "agent"
                ? "The item's secrets are per agent: an item cannot mix them with a shared one."
                : null);
          items.push(
            reason
              ? { ...base, state: "stays", reason }
              : { ...base, state: "to_move" },
          );
        }
      }
    }
    return items;
  }

  /**
   * Moves one stored template credential into an account secret and points the
   * item at it, without returning the value. An env item is replaced by an
   * exposed attachment of the secret to the template. 409 when an existing
   * secret of the name holds another value, here or on a following agent.
   * Following agents change at once; there is no rollback without the value.
   */
  async moveItemToSecret(
    actor: TemplateActor,
    templateId: string,
    input: TemplateSecretMoveInput,
  ): Promise<TemplateSecretMoveResult> {
    const store = this.secretStore;
    if (!store) throw new NotFoundError("the secret store is not available");
    const template = await this.load(actor, templateId);
    const candidate = (await this.secretMoveInventory(actor, templateId)).find(
      (c) =>
        c.kind === input.kind &&
        c.key === input.key &&
        c.header === input.header,
    );
    if (!candidate) {
      throw new NotFoundError("the template stores no such credential");
    }
    if (candidate.state !== "to_move") {
      throw new UnprocessableEntityError(candidate.reason ?? "cannot be moved");
    }
    const item = template.items.find(
      (it) => it.kind === input.kind && it.key === input.key,
    );
    if (!item) throw new NotFoundError("item not found");
    const opened = openTemplateItemPayload(
      input.kind,
      item.payload as TemplateItemPayload,
      this.crypto,
    ) as Record<string, unknown>;

    let name: string;
    let value: string;
    let next: Record<string, unknown> | null = null;
    if (input.kind === "env") {
      if (input.secretName !== undefined && input.secretName !== input.key) {
        throw new UnprocessableEntityError(
          "an env item's secret keeps the variable's name",
        );
      }
      name = validateSecretName(input.key);
      value = String(opened.value ?? "");
    } else if (input.kind === "credentialRoute") {
      name = validateSecretName(input.secretName);
      const { credentialValue, ...rest } = opened;
      value = String(credentialValue);
      next = {
        ...rest,
        credentialSource: `${SECRET_SOURCE_PREFIX}${name}`,
        secretScope: "shared",
      };
    } else {
      name = validateSecretName(input.secretName);
      const header = input.header as string;
      const { [header]: stored, ...rest } = opened.credentials as Record<
        string,
        string
      >;
      value = stored ?? "";
      if (input.scheme !== undefined) {
        value = stripAuthScheme(value, input.scheme);
      }
      const { credentials: _old, ...definition } = opened;
      next = {
        ...definition,
        ...(Object.keys(rest).length > 0 ? { credentials: rest } : {}),
        secretHeaders: {
          ...((opened.secretHeaders ?? {}) as Record<string, unknown>),
          [header]: {
            secret: name,
            ...(input.scheme !== undefined ? { scheme: input.scheme } : {}),
          },
        },
        secretScope: "shared",
      };
    }
    validateSecretValue(value);
    const written = next
      ? normalizeTemplateItem(
          { kind: input.kind, key: input.key, payload: next },
          this.phaseMethodology,
        )
      : null;

    await this.assertFollowersKeepValue(template, name, value, input.kind);
    const existing = await store.matchAccountSecret(
      template.accountId,
      name,
      value,
    );
    if (existing && !existing.same) {
      throw new ConflictError(
        `the account secret ${name} holds a different value: use another name, or resolve which value is right first`,
      );
    }
    const secretId =
      existing?.secretId ??
      (await store.createAccountSecret(template.accountId, { name, value })).id;
    try {
      await this.prisma.$transaction(async (tx) => {
        const where = {
          templateId_kind_key: {
            templateId,
            kind: input.kind,
            key: input.key,
          },
        };
        if (written) {
          await tx.agentTemplateItem.update({
            where,
            data: { payload: this.seal(written, undefined) },
          });
        } else {
          await tx.agentTemplateItem.delete({ where });
          // Hand-made (managedBy null): no item names it, so it must survive
          // the next item write.
          await tx.accountSecretAttachment.upsert({
            where: { secretId_templateId: { secretId, templateId } },
            create: { secretId, templateId, delivery: "exposed" },
            update: { delivery: "exposed", managedBy: null },
          });
        }
        await tx.agentTemplate.update({
          where: { id: templateId },
          data: { updatedAt: new Date() },
        });
        await this.syncAttachments(tx, template, written ? [written] : []);
      });
    } catch (err) {
      if (!existing) {
        await store.deleteAccountSecret(template.accountId, secretId, {
          confirm: true,
        });
      }
      throw err;
    }
    await this.propagate(template);
    return {
      kind: input.kind,
      key: input.key,
      ...(input.header !== undefined ? { header: input.header } : {}),
      secretName: name,
      reused: existing !== null,
    };
  }

  /**
   * 409 when a following agent would end up with another value under `name`
   * (its own secret), lose an env value (a brokered attachment of its own), or
   * be given a variable it removed (a disabled env row: the template item skips
   * it, an exposed attachment would not).
   */
  private async assertFollowersKeepValue(
    template: { accountId: string; specialty: string | null },
    name: string,
    value: string,
    kind: string,
  ): Promise<void> {
    const store = this.secretStore as TemplateSecretMoveStore;
    // No agent follows a template without a type.
    if (template.specialty === null) return;
    const followers = await this.prisma.agent.findMany({
      where: {
        accountId: template.accountId,
        templateDetached: false,
        specialty: template.specialty,
      },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
    const removedBy = new Set(
      kind === "env"
        ? (
            await this.prisma.agentEnv.findMany({
              where: {
                agentId: { in: followers.map((a) => a.id) },
                key: name,
                source: "custom",
                enabled: false,
              },
              select: { agentId: true },
            })
          ).map((row) => row.agentId)
        : [],
    );
    const blocked: string[] = [];
    const removed: string[] = [];
    for (const agent of followers) {
      const found = await store.matchEffectiveSecret(agent.id, name, value);
      // A disabled row next to an exposed secret is a moved copy, not a removal.
      if (removedBy.has(agent.id) && found?.secret.delivery !== "exposed") {
        removed.push(agent.name);
      }
      if (!found) continue;
      const { secret, same } = found;
      const notExposed =
        kind === "env" &&
        secret.delivery !== "exposed" &&
        secret.via === "agent";
      if ((secret.source === "agent" && !same) || notExposed) {
        blocked.push(agent.name);
      }
    }
    if (blocked.length > 0) {
      throw new ConflictError(
        `these agents have their own use of ${name} with another value or delivery: ${blocked.join(", ")}`,
      );
    }
    if (removed.length > 0) {
      throw new ConflictError(
        `these agents removed the variable ${name} and would be given it again: ${removed.join(", ")}`,
      );
    }
  }

  /** Add or replace one item of a template. */
  async putItem(
    actor: TemplateActor,
    templateId: string,
    input: TemplateItemInput,
  ): Promise<TemplateView> {
    const existing = await this.load(actor, templateId);
    const item = normalizeTemplateItem(input, this.phaseMethodology, {
      allowDeniedEnvKey: true,
    });
    const prior = existing.items.find(
      (it) => it.kind === item.kind && it.key === item.key,
    );
    this.assertEnvItemAllowed(item, prior?.payload);
    this.assertRouteLiteralAllowed(item, prior?.payload);
    this.assertRouteAccountAllowed(item);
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
    const rotated: string[] = [];
    const payload = this.seal(item, prior?.payload, rotated);
    // Only a write of an npm route can break the limit; other writes to a
    // template that already holds two (from a boot conversion) still work.
    if (item.kind === "credentialRoute" && item.payload.kind === "npm") {
      assertOneTemplateNpmRoute([
        ...existing.items.filter((it) => it !== prior),
        { ...item, payload },
      ]);
    }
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
   * to add). The account must exist (422 otherwise); the template seed passes
   * the bootstrap account (template-seed.ts). In one transaction under a constant advisory lock, so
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
    assertOneTemplateNpmRoute(items);
    const result = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(${MANAGED_ITEMS_LOCK_KEY}::bigint)::text`;
        const existing = await tx.agentTemplate.findMany({
          where: { accountId, specialty: { not: null } },
          include: { items: true },
        });
        const bySpecialty = new Map(
          existing.map((t) => [t.specialty as string, t]),
        );
        const specialties =
          items.length === 0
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
      specialty: string;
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
