/**
 * admin/src/agent-template-reconcile.ts
 * ATP-2.1: per-agent template reconcile — the generalization of
 * reconcileSystemCrons() (agent-cron-jobs.ts) to env, tools, plugins and
 * crons.
 *
 * reconcile(agentId) resolves the agent's merged template
 * (agent-template-merge.ts: specialty defaults, then the account's
 * template for the agent's type; an agent with no account gets only the
 * specialty defaults) and applies it in ONE transaction, so a failure leaves
 * no partial writes:
 *
 * - Missing items are created with source="template".
 * - Rows with source="template" track the template: edited in place (ids
 *   stay stable), and deleted once no layer defines their key (orphans).
 * - Marketplaces (TMK-2.3) follow the plugin rules, keyed by name, on
 *   AgentMarketplace.rowSource: created and updated in place (source/ref)
 *   through AgentMarketplaceService.addFromTemplate(), adopted when an enabled
 *   custom row has the same source and ref, and deleted as orphans. A custom
 *   row with the same name but a different source/ref is left alone and
 *   reported in `conflicts` (marketplace_conflict). They run before plugins,
 *   whose "<plugin>@<marketplace>" names refer to them.
 * - Rows with source="custom" are never modified. That covers admin edits and
 *   tombstones (ATP-1.2 turns a deleted template row into enabled=false,
 *   source=custom), so a deleted inherited row is never re-added.
 * - Adoption: an enabled custom row whose value already equals the template
 *   value becomes source="template" (existing agents start all-custom). A
 *   same-named user cron is adopted only when schedule and prompt match;
 *   otherwise it is left alone and reported in `conflicts`.
 * - The specialty's default crons stay system crons (system=true), applied
 *   through applySystemCronDefaults(); a template cron with the same name
 *   overrides the default's fields in place.
 * - The tool rows are never reduced to zero enabled patterns (the runtime
 *   ignores an empty allowedTools); such removals are skipped and flagged.
 * - Monitor runs shell commands without a Bash grant, so the specialty
 *   default follows Bash: when the merged template has Bash, the row is created
 *   only if the unscoped `Bash` row is enabled after this pass. An existing
 *   Monitor row is left as it is, and a `Monitor` item in an account template
 *   is applied like any other.
 * - MCP servers (CFGUX-10.3) follow the plugin rules, keyed by name, on
 *   AgentMcpServer.source: created with source="template" (an `oauth` server
 *   with no connection), updated in place (definition, auth type and header
 *   credentials, decrypted from the template and re-encrypted for the row),
 *   adopted when an enabled custom row already equals the template, and
 *   deleted as orphans. Custom rows and tombstones are never touched.
 * - Custom credential routes (CFGUX-10.5) follow the MCP server rules on
 *   AgentCredentialRoute.source, keyed by route name: the literal is
 *   decrypted from the template and re-encrypted for the row, a changed
 *   literal on a template row is reported in `rotated` (key only, never a
 *   value), and platform-generated route names are never written.
 * - Items that reference secrets (agent-template-secrets.ts) write the names,
 *   never a value; a `shared` reference also records the approval of its
 *   destination on the row. Results report which secrets the agent is missing.
 *   Syncing a detached agent skips an item whose secret it cannot receive.
 * - The specialty is read on every run, so a changed specialty re-resolves:
 *   the old type's template rows become orphans, the new type's are added.
 * - A detached agent (Agent.templateDetached) and an agent whose specialty is
 *   neither built in nor extension-supplied are left untouched.
 *
 * Only payload fields a cron template item actually sets are tracked on an
 * existing row; unset fields take their defaults on create only.
 *
 * preview(agentId) and sync(agentId) are the manual, one-off counterparts:
 * both run the same per-agent reconcile (ignoring the detach flag) plus the
 * template `setting` classification. preview() always rolls its transaction back, so it
 * writes nothing and reports what sync() would do; sync() commits, applying
 * the apply/adopt settings too (never a customized one), and never touches templateDetached.
 */

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import { isOrgRepo } from "@app-vitals/agent-lib/org-repo";
import {
  type AgentCredentialRoute,
  type AgentCronJob,
  type AgentEnv,
  type AgentMarketplace,
  type AgentMcpServer,
  type AgentPlugin,
  type AgentTool,
  Prisma,
  type PrismaClient,
} from "../prisma/client/client.ts";
import { prepareServicesForSave } from "./account-allowed-services.ts";
import type { ServicesMap } from "./account-service-allowlist.ts";
import { routeSecretFingerprint } from "./agent-credential-routes.ts";
import { applySystemCronDefaults, isValidCron } from "./agent-cron-jobs.ts";
import type { AgentImageApplier } from "./agent-image-assignment.ts";
import { AgentMarketplaceService } from "./agent-marketplaces.ts";
import { mcpSecretFingerprint } from "./agent-mcp-servers.ts";
import { AgentMemberService } from "./agent-members.ts";
import { isRuntimeCredentialName } from "./agent-runtime-credentials.ts";
import { RUNTIME_ENV_KEY } from "./agent-runtime-fields.ts";
import type { AgentServicesApplier } from "./agent-services-assignment.ts";
import { loadAllowlistEntries } from "./agent-services-preparer.ts";
import { isSlackAppEnvName } from "./agent-slack-app.ts";
import {
  type CredentialRouteRowFields,
  type CredentialRouteRowState,
  credentialRouteRowFieldsOf,
  isPlatformCredentialRouteName,
  normalizeTemplateCredentialRoute,
  planTemplateCredentialRoutes,
} from "./agent-template-credential-routes.ts";
import {
  classifyTemplateSettings,
  getTemplateField,
  type TemplateFieldClassification,
} from "./agent-template-fields.ts";
import {
  type AgentTemplateItemKind,
  isTemplateProvisioningSettingKey,
  isTemplateSettingKey,
  openTemplateItemPayload,
  TEMPLATE_ENV_DENYLIST,
  type TemplateItemPayload,
  type TemplateProvisioningSettingKey,
  type TemplateSettingKey,
} from "./agent-template-items.ts";
import {
  type McpServerRowFields,
  type McpServerRowState,
  mcpServerRowFieldsOf,
  normalizeMcpServerTemplateItem,
  planTemplateMcpServers,
} from "./agent-template-mcp-servers.ts";
import {
  appliedMembers,
  planTemplateMembers,
  sameMemberList,
  TEMPLATE_MEMBERS_RECORD_KEY,
  type TemplateMemberPlan,
} from "./agent-template-members.ts";
import {
  type MergedTemplate,
  type MergedTemplateItem,
  mergeTemplateLayers,
  resolveSpecialtyDefaultSet,
  type SpecialtyDefaultSet,
  specialtyDefaultLayer,
  TEMPLATE_ITEM_ORDER,
  type TemplateLayerInput,
} from "./agent-template-merge.ts";
import {
  appliedRepos,
  planTemplateRepos,
  repoNameCollides,
  sameRepoList,
  TEMPLATE_REPOS_RECORD_KEY,
  type TemplateRepoPlan,
} from "./agent-template-repos.ts";
import {
  summarizeTemplateSecrets,
  type TemplateSecretRequirement,
  type TemplateSecretStatus,
  type TemplateSecretSummary,
  templateSecretRefs,
} from "./agent-template-secrets.ts";
import type {
  AgentPhaseMethodologyServiceLike,
  PhaseMethodologyApplyResult,
  PhaseMethodologyTemplateEntry,
} from "./api.ts";
import { ConflictError, NotFoundError } from "./errors.ts";
import { GOOGLE_SERVICE_ACCOUNT_SOURCE_KIND } from "./google-service-account-tokens.ts";
import { whereToSetManagedName } from "./managed-env-names.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";
import type { ReferencedSecretStore } from "./secret-references.ts";
import type { EffectiveSecret } from "./secret-store.ts";
import type {
  SpecialtyDefaultCron,
  SpecialtyDefaultsResolver,
} from "./specialty-defaults.ts";
import type { SpecialtyTypeResolver } from "./specialty-types.ts";
import type { TokenCrypto } from "./token-crypto.ts";

export interface TemplateReconcileCounts {
  created: number;
  updated: number;
  adopted: number;
  deleted: number;
}

export interface TemplateReconcileConflict {
  kind: AgentTemplateItemKind;
  key: string;
  reason:
    | "cron_name_conflict"
    | "invalid_cron_schedule"
    | "denylisted_env_key"
    | "marketplace_conflict"
    | "phase_methodology_conflict"
    /** CFGUX-8.5: the template's image no longer exists in the agent's account. */
    | "image_deleted"
    /** CFGUX-8.6: the template's services no longer parse or pass the account allowlist. */
    | "services_not_allowed"
    /** CFGUX-10.2: a template member has no account membership and cannot be added. */
    | "member_not_addable"
    /** The agent already has another npm credential route; only one works. */
    | "npm_route_exists";
}

export interface TemplateReconcilePhaseMethodology
  extends TemplateReconcileCounts {
  /** The port call threw; retried on the next reconcile. */
  failed?: string;
  /** The port lacks the method (or no port): nothing was applied. */
  noop?: boolean;
}

export interface TemplateReconcileResultSystemCrons {
  created: number;
  updated: number;
  deleted: number;
}

export interface TemplateReconcileResult {
  agentId: string;
  /** "detached" / "unknown_specialty": nothing was written. */
  status: "reconciled" | "detached" | "unknown_specialty";
  /** Template-tracked rows (system crons are counted in `systemCrons`). */
  counts: Record<
    Exclude<
      AgentTemplateItemKind,
      | "marketplace"
      | "setting"
      | "phaseMethodology"
      | "repo"
      | "member"
      | "mcpServer"
      | "credentialRoute"
    >,
    TemplateReconcileCounts
  > & {
    /** TMK-2.3: optional so the exported shape stays additive for consumers. */
    marketplace?: TemplateReconcileCounts;
    /** CFGUX-10.3: optional for the same reason. */
    mcpServer?: TemplateReconcileCounts;
    /** CFGUX-10.5: optional for the same reason. */
    credentialRoute?: TemplateReconcileCounts;
    /** Optional: only set by the public reconcile()/reset() entry points. */
    phaseMethodology?: TemplateReconcilePhaseMethodology;
  };
  systemCrons: TemplateReconcileResultSystemCrons;
  /** Template items deliberately not applied. */
  conflicts: TemplateReconcileConflict[];
  /** True when tool removals/disables were skipped to keep one enabled tool. */
  toolsEmptyGuarded: boolean;
  /**
   * CFGUX-10.5: template items whose shared credential this run replaces on
   * the agent, by kind and key only (never a value). Optional (additive);
   * set only when non-empty.
   */
  rotated?: TemplateReconcileRotation[];
  /**
   * Where each secret the template's items need stands (names only). Optional
   * (additive); set only when the items the agent follows reference a secret.
   */
  secrets?: TemplateSecretStatus[];
  /** Set with `secrets`: true when a required secret is missing. */
  incomplete?: boolean;
}

/** One rotated shared credential: names the item, never a value. */
export interface TemplateReconcileRotation {
  kind: AgentTemplateItemKind;
  key: string;
}

/** Kinds whose custom rows preview() reports as left alone. */
export type TemplateLeftAloneKind =
  | "env"
  | "tool"
  | "plugin"
  | "cron"
  | "marketplace";

/**
 * Left-alone counts per kind. CFGUX-10.3: `mcpServer` is optional so the
 * exported shape stays additive for consumers.
 */
export type TemplateLeftAloneCounts = Record<TemplateLeftAloneKind, number> & {
  mcpServer?: number;
  /** CFGUX-10.5: optional for the same reason. */
  credentialRoute?: number;
};

/** What preview() reports: the result sync() would produce, minus the port. */
export interface TemplateReconcilePreview extends TemplateReconcileResult {
  /**
   * Every template setting classified against the agent and its applied
   * record: apply, leave (customized on the agent), adopt or unchanged.
   */
  settings: TemplateFieldClassification[];
  /** CFGUX-8.4: what Sync does with the template's repos (optional: additive). */
  repos?: TemplateRepoPlan;
  /** CFGUX-10.2: what Sync does with the template's members (optional: additive). */
  members?: TemplateMemberPlan;
  /**
   * Custom rows (overrides and tombstones) for keys the template defines,
   * which a reconcile never modifies, per kind.
   */
  leftAlone: TemplateLeftAloneCounts;
}

/** What sync() applied: the reconcile result plus the settings it wrote. */
export interface TemplateReconcileSyncResult extends TemplateReconcileResult {
  settings: TemplateFieldClassification[];
  /** CFGUX-8.4: the repos Sync added and what it left alone. */
  repos?: TemplateRepoPlan;
  /** CFGUX-10.2: the members Sync added and what it left alone. */
  members?: TemplateMemberPlan;
  /** CFGUX-8.5: the image assignment's workload warning, when it had one. */
  warning?: string;
}

/** The agent's rows (after a reconcile) that leftAloneCounts() looks at. */
export interface TemplateLeftAloneRows {
  env: { key: string; source: string }[];
  tool: { pattern: string; source: string }[];
  plugin: { name: string; source: string }[];
  cron: { name: string | null; source: string; system: boolean }[];
  marketplace: { name: string; rowSource: string }[];
  /** CFGUX-10.3: optional so the exported shape stays additive. */
  mcpServer?: { name: string; source: string }[];
  /** CFGUX-10.5: optional so the exported shape stays additive. */
  credentialRoute?: { name: string; source: string }[];
}

export const zeroLeftAlone = (): Record<TemplateLeftAloneKind, number> => ({
  env: 0,
  tool: 0,
  plugin: 0,
  cron: 0,
  marketplace: 0,
});

/**
 * Custom rows whose kind and key the merged template defines. Follows the
 * exclusions of the reset step: system crons and denylisted env keys are not
 * template-managed, so they never count.
 */
export function leftAloneCounts(
  merged: Pick<
    MergedTemplate,
    | "env"
    | "tool"
    | "plugin"
    | "cron"
    | "marketplace"
    | "mcpServer"
    | "credentialRoute"
  >,
  systemCronNames: ReadonlySet<string>,
  rows: TemplateLeftAloneRows,
): TemplateLeftAloneCounts {
  const out: TemplateLeftAloneCounts = zeroLeftAlone();
  out.env = rows.env.filter(
    (r) =>
      r.source === "custom" &&
      merged.env.has(r.key) &&
      !TEMPLATE_ENV_DENYLIST.has(r.key.toUpperCase()),
  ).length;
  out.tool = rows.tool.filter(
    (r) => r.source === "custom" && merged.tool.has(r.pattern),
  ).length;
  out.plugin = rows.plugin.filter(
    (r) => r.source === "custom" && merged.plugin.has(r.name),
  ).length;
  out.cron = rows.cron.filter(
    (r) =>
      !r.system &&
      r.source === "custom" &&
      r.name !== null &&
      merged.cron.has(r.name) &&
      !systemCronNames.has(r.name),
  ).length;
  out.marketplace = rows.marketplace.filter(
    (r) => r.rowSource === "custom" && merged.marketplace.has(r.name),
  ).length;
  if (rows.mcpServer) {
    out.mcpServer = rows.mcpServer.filter(
      (r) => r.source === "custom" && (merged.mcpServer?.has(r.name) ?? false),
    ).length;
  }
  if (rows.credentialRoute) {
    out.credentialRoute = rows.credentialRoute.filter(
      (r) =>
        r.source === "custom" && (merged.credentialRoute?.has(r.name) ?? false),
    ).length;
  }
  return out;
}

const zeroCounts = (): TemplateReconcileCounts => ({
  created: 0,
  updated: 0,
  adopted: 0,
  deleted: 0,
});

function emptyResult(
  agentId: string,
  status: TemplateReconcileResult["status"],
): TemplateReconcileResult {
  return {
    agentId,
    status,
    counts: {
      env: zeroCounts(),
      tool: zeroCounts(),
      plugin: zeroCounts(),
      cron: zeroCounts(),
      marketplace: zeroCounts(),
      mcpServer: zeroCounts(),
      credentialRoute: zeroCounts(),
    },
    systemCrons: { created: 0, updated: 0, deleted: 0 },
    conflicts: [],
    toolsEmptyGuarded: false,
  };
}

const enabledOf = (payload: Record<string, unknown>): boolean =>
  payload.enabled !== false;

const versionOf = (payload: Record<string, unknown>): string | null =>
  typeof payload.version === "string" ? payload.version : null;

/** Cron row fields a template item may set, in row column names. */
const CRON_FIELDS = [
  "schedule",
  "prompt",
  "channel",
  "user",
  "silent",
  "preCheck",
  "enabled",
] as const;
type CronField = (typeof CRON_FIELDS)[number];
type CronFields = { [K in CronField]?: AgentCronJob[K] };

/** The row fields `payload` sets (absent keys are not tracked). */
function cronFieldsOf(payload: Record<string, unknown>): CronFields {
  const out: CronFields = {};
  if (typeof payload.schedule === "string") out.schedule = payload.schedule;
  if (typeof payload.prompt === "string") out.prompt = payload.prompt;
  if ("channel" in payload) out.channel = (payload.channel as string) ?? null;
  if ("user" in payload) out.user = (payload.user as string) ?? null;
  if (typeof payload.silent === "boolean") out.silent = payload.silent;
  if ("preCheck" in payload) {
    out.preCheck = (payload.preCheck as string) ?? null;
  }
  if (typeof payload.enabled === "boolean") out.enabled = payload.enabled;
  return out;
}

/** The subset of `want` that differs from `row`. */
function cronDiff(row: AgentCronJob, want: CronFields): CronFields {
  const diff: CronFields = {};
  for (const field of CRON_FIELDS) {
    const value = want[field];
    if (value === undefined) continue;
    // A lockdown-disabled cron stays disabled until the lockdown lifts.
    if (field === "enabled" && row.lockdownDisabledAt !== null) continue;
    if (row[field] !== value) Object.assign(diff, { [field]: value });
  }
  return diff;
}

/** run()'s result plus the phase entries to hand the port after commit. */
interface RunOutput {
  result: TemplateReconcileResult;
  /** The secrets the followed items need, resolved after the transaction. */
  requirements?: TemplateSecretRequirement[];
  /** Undefined when nothing was reconciled (detached / unknown specialty). */
  desired?: PhaseMethodologyTemplateEntry[];
  /** Set with `desired`: what preview()/sync() need beyond the result. */
  merged?: MergedTemplate;
  defaults?: SpecialtyDefaultSet;
}

/** Internal run() switches. */
interface RunOptions {
  /** preview()/sync(): reconcile a detached agent too. */
  ignoreDetached?: boolean;
  /** With ignoreDetached: the secrets the agent receives as it is now. */
  effective?: readonly EffectiveSecret[];
}

/** Thrown by preview() to roll its transaction back; carries the payload. */
class PreviewRollback {
  constructor(
    readonly preview: TemplateReconcilePreview,
    readonly requirements: readonly TemplateSecretRequirement[],
  ) {}
}

/** Template setting values by field key (each valid for its registry field). */
export type TemplateSettingValues = Partial<
  Record<TemplateSettingKey, unknown>
>;

/** The merged `setting` items whose value is valid for their registry field. */
function settingsOf(
  items: Iterable<MergedTemplateItem>,
): TemplateSettingValues {
  const out: TemplateSettingValues = {};
  for (const item of items) {
    const parsed = isTemplateSettingKey(item.key)
      ? getTemplateField(item.key)?.parse(item.payload.value)
      : undefined;
    if (parsed !== undefined) out[item.key as TemplateSettingKey] = parsed;
  }
  return out;
}

/** True when `imageId` is an image of `accountId` (CFGUX-8.5). */
async function imageInAccount(
  db: PrismaTransactionClient,
  accountId: string | null | undefined,
  imageId: string,
): Promise<boolean> {
  if (!accountId) return false;
  const row = await db.accountImage.findFirst({
    where: { id: imageId, accountId },
    select: { id: true },
  });
  return row !== null;
}

/**
 * CFGUX-8.6: the template's services text through the agent API's pipeline
 * (parse, account allowlist, digest pinning). The pinned map, or undefined
 * when the text no longer parses or an image is no longer allowed.
 */
async function pinTemplateServices(
  db: PrismaTransactionClient,
  accountId: string | null | undefined,
  text: string,
): Promise<Record<string, unknown> | undefined> {
  if (!accountId) return undefined;
  const prepared = prepareServicesForSave(
    text,
    await loadAllowlistEntries(db, accountId),
  );
  return prepared.ok ? prepared.services : undefined;
}

/**
 * The merged phaseMethodology items as port entries. Always the full list,
 * even for a narrowed reset: the port deletes template rows not in it.
 */
function desiredPhases(
  merged: MergedTemplate,
): PhaseMethodologyTemplateEntry[] {
  const out: PhaseMethodologyTemplateEntry[] = [];
  for (const item of merged.phaseMethodology?.values() ?? []) {
    const { subagentType } = item.payload;
    if (typeof subagentType === "string" && subagentType !== "") {
      out.push({ phase: item.key, subagentType });
    }
  }
  return out;
}

export class AgentTemplateReconcileService {
  constructor(
    private prisma: PrismaClient,
    private crypto: TokenCrypto,
    private specialtyRegistry: Pick<SpecialtyTypeResolver, "tryGetType">,
    private specialtyDefaults: SpecialtyDefaultsResolver = () => undefined,
    private phaseMethodology?: AgentPhaseMethodologyServiceLike,
  ) {}

  /**
   * CFGUX-8.5: the service Sync assigns a template image through (the one the
   * agent image API uses, so the workload update and warning match). Absent,
   * Sync writes the column only.
   */
  private imageApplier?: AgentImageApplier;

  setImageApplier(applier?: AgentImageApplier): void {
    this.imageApplier = applier;
  }

  /**
   * CFGUX-8.6: the service Sync writes template services through (saves the
   * pinned map and reconciles the workload like the agent API). Absent, Sync
   * writes the column only.
   */
  private servicesApplier?: AgentServicesApplier;

  setServicesApplier(applier?: AgentServicesApplier): void {
    this.servicesApplier = applier;
  }

  /**
   * Where template secret requirements are checked. Absent: results carry no
   * `secrets` and secretStatus() reports none. Reads names only.
   */
  private secretStore?: Pick<ReferencedSecretStore, "listEffectiveSecrets">;

  setSecretStore(
    store?: Pick<ReferencedSecretStore, "listEffectiveSecrets">,
  ): void {
    this.secretStore = store;
  }

  /**
   * Where the secrets of the template items an agent follows stand, for the
   * agent as it is now (nothing is reconciled). A detached agent follows
   * none. Names only; authorization is the caller's (agent-scoped routes).
   */
  async secretStatus(agentId: string): Promise<TemplateSecretSummary> {
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { specialty: true, accountId: true, templateDetached: true },
    });
    if (!agent) throw new NotFoundError(`agent ${agentId} not found`);
    const merged = agent.templateDetached
      ? undefined
      : await this.resolveMerged(agent);
    const requirements = merged
      ? await this.requirementsFor(
          this.prisma as PrismaTransactionClient,
          agentId,
          merged,
        )
      : [];
    return this.summarize(agentId, requirements);
  }

  /**
   * The secrets needed by the enabled items the agent follows: an item whose
   * route or server the agent replaced or deleted (a custom row) asks nothing.
   */
  private async requirementsFor(
    db: PrismaTransactionClient,
    agentId: string,
    merged: MergedTemplate,
  ): Promise<TemplateSecretRequirement[]> {
    const items = (
      [
        ["credentialRoute", merged.credentialRoute],
        ["mcpServer", merged.mcpServer],
      ] as const
    ).flatMap(([kind, map]) =>
      [...(map?.values() ?? [])]
        .filter((item) => enabledOf(item.payload))
        .flatMap((item) =>
          templateSecretRefs(kind, item.payload).map((ref) => ({
            kind,
            key: item.key,
            ...ref,
          })),
        ),
    );
    if (items.length === 0) return [];
    const custom = {
      where: { agentId, source: "custom" },
      select: { name: true },
    };
    const [routes, servers] = await Promise.all([
      db.agentCredentialRoute.findMany(custom),
      db.agentMcpServer.findMany(custom),
    ]);
    const replaced = {
      credentialRoute: new Set(routes.map((r) => r.name)),
      mcpServer: new Set(servers.map((s) => s.name)),
    };
    return items
      .filter((item) => !replaced[item.kind].has(item.key))
      .sort((a, b) =>
        `${a.kind}:${a.key}:${a.name}`.localeCompare(
          `${b.kind}:${b.key}:${b.name}`,
        ),
      );
  }

  private async summarize(
    agentId: string,
    requirements: readonly TemplateSecretRequirement[],
  ): Promise<TemplateSecretSummary> {
    if (!this.secretStore || requirements.length === 0) {
      return { secrets: [], incomplete: false };
    }
    return summarizeTemplateSecrets(
      requirements,
      await this.secretStore.listEffectiveSecrets(agentId),
    );
  }

  /** Adds `secrets` / `incomplete` to a result, after its transaction. */
  private async reportSecrets(out: RunOutput): Promise<void> {
    const summary = await this.summarize(
      out.result.agentId,
      out.requirements ?? [],
    );
    if (summary.secrets.length === 0) return;
    out.result.secrets = summary.secrets;
    out.result.incomplete = summary.incomplete;
  }

  /** Late-bind the port: extensions resolve after this service is built. */
  setPhaseMethodologyPort(port?: AgentPhaseMethodologyServiceLike): void {
    this.phaseMethodology = port;
  }

  /**
   * Reconcile one agent against its merged template, in one transaction.
   * Pass `tx` to join a caller's transaction instead (createAgent() seeds the
   * template inside its create transaction); a failure then rolls back with
   * the caller's writes.
   */
  async reconcile(
    agentId: string,
    tx?: PrismaTransactionClient,
  ): Promise<TemplateReconcileResult> {
    // A joined caller transaction has not committed yet, so the phase port
    // is skipped; the next standalone reconcile applies it.
    if (tx) return (await this.run(tx, agentId)).result;
    const out = await this.prisma.$transaction((t) => this.run(t, agentId));
    await this.reportSecrets(out);
    await this.applyPhases(out, "applyTemplate");
    return out.result;
  }

  /**
   * What sync() would do for this agent, without writing anything: the same
   * reconcile (a detached agent included) and setting drift run in a
   * transaction that always rolls back. Phase methodology is not previewed.
   */
  async preview(agentId: string): Promise<TemplateReconcilePreview> {
    const effective = await this.secretStore?.listEffectiveSecrets(agentId);
    try {
      await this.prisma.$transaction(async (tx) => {
        const { out, settings, repos, members } = await this.runWithSettings(
          tx,
          agentId,
          effective,
        );
        const { merged, defaults } = out;
        const leftAlone =
          merged && defaults
            ? await this.leftAloneFor(tx, agentId, merged, defaults)
            : zeroLeftAlone();
        throw new PreviewRollback(
          { ...out.result, settings, repos, members, leftAlone },
          out.requirements ?? [],
        );
      });
    } catch (err) {
      if (err instanceof PreviewRollback) {
        const summary = await this.summarize(agentId, err.requirements);
        return summary.secrets.length === 0
          ? err.preview
          : { ...err.preview, ...summary };
      }
      throw err;
    }
    // Unreachable: the callback always throws.
    throw new Error("template preview: transaction did not roll back");
  }

  /**
   * One-off sync: reconcile the agent against its template (a detached agent
   * included) and apply the drifted settings, in one transaction. Custom rows
   * and tombstones stay; templateDetached is never changed. A detached agent
   * does not receive its template's attached secrets, so an item naming a
   * secret it cannot receive is skipped (an existing row, such as a working
   * literal, stays) and reported as missing.
   */
  async sync(agentId: string): Promise<TemplateReconcileSyncResult> {
    // Settings with an applier (the image, CFGUX-8.6 services) go through the
    // service the agent API uses after this commit (it writes the same row and
    // reconciles the workload); their record entry is written once applied.
    const viaApplier: { key: string; value: unknown }[] = [];
    const effective = await this.secretStore?.listEffectiveSecrets(agentId);
    const { out, settings, repos, members } = await this.prisma.$transaction(
      async (tx) => {
        const r = await this.runWithSettings(tx, agentId, effective);
        const viaService = (c: TemplateFieldClassification): boolean =>
          c.action === "apply" &&
          ((c.key === "imageId" && this.imageApplier !== undefined) ||
            (c.key === "services" && this.servicesApplier !== undefined));
        const apply = r.settings.filter((c) => c.action === "apply");
        const adopt = r.settings.filter((c) => c.action === "adopt");
        const direct = apply.filter((c) => !viaService(c));
        for (const c of apply.filter(viaService)) {
          viaApplier.push({ key: c.key, value: c.templateValue });
        }
        const repoChanged =
          r.repos.add.length > 0 ||
          !sameRepoList(r.repos.nextApplied, appliedRepos(r.applied));
        const memberChanged =
          r.members.add.length > 0 ||
          !sameMemberList(r.members.nextApplied, appliedMembers(r.applied));
        if (
          direct.length > 0 ||
          adopt.length > 0 ||
          repoChanged ||
          memberChanged
        ) {
          const data: Record<string, unknown> = {};
          const applied: Record<string, unknown> = {
            ...r.applied,
          };
          for (const c of direct) {
            Object.assign(
              data,
              getTemplateField(c.key)?.toUpdate(c.templateValue),
            );
          }
          for (const c of [...direct, ...adopt])
            applied[c.key] = c.templateValue;
          if (repoChanged) {
            if (r.repos.add.length > 0) {
              data.repos = [...r.agentRepos, ...r.repos.add];
            }
            applied[TEMPLATE_REPOS_RECORD_KEY] = r.repos.nextApplied;
          }
          if (memberChanged) {
            // The agent page's add path; never a removal.
            const service = new AgentMemberService(this.prisma);
            for (const email of r.members.add) {
              await service.add(agentId, email, tx);
            }
            applied[TEMPLATE_MEMBERS_RECORD_KEY] = r.members.nextApplied;
          }
          await tx.agent.update({
            where: { id: agentId },
            data: {
              ...data,
              templateApplied: applied as Prisma.InputJsonObject,
            },
          });
        }
        return r;
      },
    );
    const warnings: string[] = [];
    for (const { key, value } of viaApplier) {
      const w =
        key === "imageId"
          ? await this.imageApplier?.(agentId, value as string)
          : await this.servicesApplier?.(agentId, value as ServicesMap);
      if (w) warnings.push(w);
      const row = await this.prisma.agent.findUnique({
        where: { id: agentId },
        select: { templateApplied: true },
      });
      const record = row?.templateApplied;
      await this.prisma.agent.update({
        where: { id: agentId },
        data: {
          templateApplied: {
            ...(record && typeof record === "object" && !Array.isArray(record)
              ? (record as Record<string, unknown>)
              : {}),
            [key]: value,
          } as Prisma.InputJsonObject,
        },
      });
    }
    const warning = warnings.join("; ");
    await this.reportSecrets(out);
    await this.applyPhases(out, "applyTemplate");
    return {
      ...out.result,
      settings,
      repos,
      members,
      ...(warning ? { warning } : {}),
    };
  }

  /** Shared by preview() and sync(): the reconcile plus the setting classification. */
  private async runWithSettings(
    tx: PrismaTransactionClient,
    agentId: string,
    effective?: readonly EffectiveSecret[],
  ): Promise<{
    out: RunOutput;
    settings: TemplateFieldClassification[];
    applied: Record<string, unknown>;
    repos: TemplateRepoPlan;
    members: TemplateMemberPlan;
    agentRepos: string[];
  }> {
    const out = await this.run(tx, agentId, undefined, {
      ignoreDetached: true,
      effective,
    });
    if (!out.merged) {
      return {
        out,
        settings: [],
        applied: {},
        repos: planTemplateRepos({ template: [], agent: [], applied: [] }),
        members: planTemplateMembers({ template: [], agent: [], applied: [] }),
        agentRepos: [],
      };
    }
    // The whole row: the template-settable fields are read by key through the
    // registry, so no coding-owned column is named here.
    const agent = await tx.agent.findUnique({ where: { id: agentId } });
    if (!agent) throw new NotFoundError(`agent ${agentId} not found`);
    const wanted = settingsOf(out.merged.setting.values());
    // CFGUX-8.6: services are re-validated at apply time and compared pinned;
    // text that no longer parses or passes the allowlist is a conflict.
    if (typeof wanted.services === "string") {
      const pinned = await pinTemplateServices(
        tx,
        agent.accountId,
        wanted.services,
      );
      if (pinned === undefined) {
        delete wanted.services;
        out.result.conflicts.push({
          kind: "setting",
          key: "services",
          reason: "services_not_allowed",
        });
      } else {
        wanted.services = pinned;
      }
    }
    // CFGUX-8.5: a template image deleted from the account is a conflict,
    // not applied (preview and sync alike).
    if (
      typeof wanted.imageId === "string" &&
      !(await imageInAccount(tx, agent.accountId, wanted.imageId))
    ) {
      delete wanted.imageId;
      out.result.conflicts.push({
        kind: "setting",
        key: "imageId",
        reason: "image_deleted",
      });
    }
    const settings = classifyTemplateSettings(
      agent,
      wanted,
      agent.templateApplied,
    );
    const rec = agent.templateApplied;
    const applied =
      rec && typeof rec === "object" && !Array.isArray(rec)
        ? { ...(rec as Record<string, unknown>) }
        : {};
    const repos = planTemplateRepos({
      template: [...(out.merged.repo?.keys() ?? [])].filter(isOrgRepo),
      agent: agent.repos,
      applied: appliedRepos(rec),
      canAdd: (repo, current) => !repoNameCollides(repo, current),
    });
    // CFGUX-10.2: members. An email without an account membership cannot be
    // added here (Sync has no caller to create one for): a conflict.
    const templateMembers = [...(out.merged.member?.keys() ?? [])];
    const agentMemberRows = await tx.agentMember.findMany({
      where: { agentId },
      select: { memberId: true },
    });
    const [onAgentRows, knownRows] = await Promise.all([
      tx.accountMember.findMany({
        where: { id: { in: agentMemberRows.map((m) => m.memberId) } },
        select: { email: true },
      }),
      tx.accountMember.findMany({
        where: { email: { in: templateMembers } },
        select: { email: true },
      }),
    ]);
    const known = new Set(knownRows.map((m) => m.email));
    const members = planTemplateMembers({
      template: templateMembers,
      agent: onAgentRows.map((m) => m.email),
      applied: appliedMembers(rec),
      canAdd: (email) => known.has(email),
    });
    for (const email of members.cannotAdd) {
      out.result.conflicts.push({
        kind: "member",
        key: email,
        reason: "member_not_addable",
      });
    }
    return { out, settings, applied, repos, members, agentRepos: agent.repos };
  }

  /** Custom rows for template-defined keys, read after the reconcile. */
  private async leftAloneFor(
    tx: PrismaTransactionClient,
    agentId: string,
    merged: MergedTemplate,
    defaults: SpecialtyDefaultSet,
  ): Promise<TemplateLeftAloneCounts> {
    const where = { where: { agentId } };
    const [env, tool, plugin, cron, marketplace, mcpServer, credentialRoute] =
      await Promise.all([
        tx.agentEnv.findMany({ ...where, select: { key: true, source: true } }),
        tx.agentTool.findMany({
          ...where,
          select: { pattern: true, source: true },
        }),
        tx.agentPlugin.findMany({
          ...where,
          select: { name: true, source: true },
        }),
        tx.agentCronJob.findMany({
          ...where,
          select: { name: true, source: true, system: true },
        }),
        tx.agentMarketplace.findMany({
          ...where,
          select: { name: true, rowSource: true },
        }),
        tx.agentMcpServer.findMany({
          ...where,
          select: { name: true, source: true },
        }),
        tx.agentCredentialRoute.findMany({
          ...where,
          select: { name: true, source: true },
        }),
      ]);
    return leftAloneCounts(merged, new Set(defaults.crons.map((c) => c.name)), {
      env,
      tool,
      plugin,
      cron,
      marketplace,
      mcpServer,
      credentialRoute,
    });
  }

  /**
   * Phase-methodology step: runs AFTER the agent's own transaction commits.
   * The port owns its rows; a throw is reported on the result and never
   * fails or rolls back the other kinds (the next reconcile retries it).
   */
  private async applyPhases(
    out: RunOutput,
    method: "applyTemplate" | "resetTemplate",
    only?: string,
  ): Promise<void> {
    if (!out.desired) return;
    const { result } = out;
    const counts: TemplateReconcilePhaseMethodology = zeroCounts();
    result.counts.phaseMethodology = counts;
    const call = this.phaseMethodology?.[method];
    if (!this.phaseMethodology || !call) {
      counts.noop = true;
      return;
    }
    try {
      // `only` narrows a reset's custom-row drop; the list stays full.
      const r = (await (only === undefined
        ? call.call(this.phaseMethodology, result.agentId, out.desired)
        : this.phaseMethodology.resetTemplate?.(
            result.agentId,
            out.desired,
            only,
          ))) as PhaseMethodologyApplyResult | undefined;
      counts.created = r?.created ?? 0;
      counts.updated = r?.updated ?? 0;
      counts.adopted = r?.adopted ?? 0;
      counts.deleted = r?.deleted ?? 0;
      for (const phase of r?.conflicts ?? []) {
        result.conflicts.push({
          kind: "phaseMethodology",
          key: phase,
          reason: "phase_methodology_conflict",
        });
      }
    } catch (err) {
      counts.failed = errorMessage(err);
      console.error(
        "template",
        `reconcile: phaseMethodology ${method} failed for agent ${result.agentId}:`,
        counts.failed,
      );
    }
  }

  /**
   * Fan a template change out to the agents that follow it: every attached
   * agent the scope covers (an account = that account's agents; a specialty
   * narrows to that type, null means every type; a null account still means
   * every agent).
   * One transaction per agent; a failing agent is logged and skipped so one
   * bad agent never blocks the rest.
   */
  async reconcileScope(scope: {
    accountId: string | null;
    specialty: string | null;
  }): Promise<{ reconciled: number; failed: number }> {
    const agents = await this.prisma.agent.findMany({
      where: {
        templateDetached: false,
        ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
        ...(scope.specialty !== null ? { specialty: scope.specialty } : {}),
      },
      select: { id: true },
    });
    let reconciled = 0;
    let failed = 0;
    for (const { id } of agents) {
      try {
        await this.reconcile(id);
        reconciled++;
      } catch (err) {
        failed++;
        console.error(
          "template",
          `fan-out: reconcile of agent ${id} failed:`,
          errorMessage(err),
        );
      }
    }
    return { reconciled, failed };
  }

  /**
   * The `setting` items the account's merged template holds
   * for a new agent of this scope, as `{ field: value }`. Settings are applied
   * only at agent creation; reconcile() never reads them. Empty for an
   * unknown specialty.
   */
  async resolveSettings(
    scope: { accountId: string | null; specialty: string },
    tx?: PrismaTransactionClient,
  ): Promise<TemplateSettingValues> {
    const settings = settingsOf(await this.resolveSettingItems(scope, tx));
    // CFGUX-8.5: a template image deleted from the account is not seeded.
    if (
      typeof settings.imageId === "string" &&
      !(await imageInAccount(
        (tx ?? this.prisma) as PrismaTransactionClient,
        scope.accountId,
        settings.imageId,
      ))
    ) {
      delete settings.imageId;
    }
    // CFGUX-8.6: services seed as the pinned map; text no longer allowed is not seeded.
    if (typeof settings.services === "string") {
      const pinned = await pinTemplateServices(
        (tx ?? this.prisma) as PrismaTransactionClient,
        scope.accountId,
        settings.services,
      );
      if (pinned === undefined) delete settings.services;
      else settings.services = pinned;
    }
    return settings;
  }

  /**
   * Like resolveSettings(), for the provisioning-only keys (not agent
   * fields): same account-over-deployment merge, empty for an unknown
   * specialty. Read when a GitHub App is created for an agent.
   */
  async resolveProvisioningSettings(
    scope: { accountId: string | null; specialty: string },
    tx?: PrismaTransactionClient,
  ): Promise<Partial<Record<TemplateProvisioningSettingKey, boolean>>> {
    const merged = await this.resolveSettingItems(scope, tx);
    const out: Partial<Record<TemplateProvisioningSettingKey, boolean>> = {};
    for (const item of merged) {
      if (
        isTemplateProvisioningSettingKey(item.key) &&
        typeof item.payload.value === "boolean"
      ) {
        out[item.key] = item.payload.value;
      }
    }
    return out;
  }

  /**
   * The `repo` items the account's merged template holds for a new agent of
   * this scope (valid `org/repo` keys, in first-seen order). Empty for an
   * unknown specialty. Read at agent creation only.
   */
  async resolveRepos(
    scope: { accountId: string | null; specialty: string },
    tx?: PrismaTransactionClient,
  ): Promise<string[]> {
    const defaults = resolveSpecialtyDefaultSet(
      scope.specialty,
      this.specialtyRegistry,
      this.specialtyDefaults,
    );
    if (!defaults) return [];
    const merged = await this.resolve(
      (tx ?? this.prisma) as PrismaTransactionClient,
      scope.accountId,
      scope.specialty,
      specialtyDefaultLayer(defaults),
    );
    return [...(merged.repo?.keys() ?? [])].filter(isOrgRepo);
  }

  /**
   * The `member` items (lowercased emails, first-seen order) the account's
   * merged template holds for a new agent of this scope. Empty for an unknown
   * specialty. Read at agent creation only.
   */
  async resolveMembers(
    scope: { accountId: string | null; specialty: string },
    tx?: PrismaTransactionClient,
  ): Promise<string[]> {
    const defaults = resolveSpecialtyDefaultSet(
      scope.specialty,
      this.specialtyRegistry,
      this.specialtyDefaults,
    );
    if (!defaults) return [];
    const merged = await this.resolve(
      (tx ?? this.prisma) as PrismaTransactionClient,
      scope.accountId,
      scope.specialty,
      specialtyDefaultLayer(defaults),
    );
    return [...(merged.member?.keys() ?? [])];
  }

  /**
   * The agent runtime the merged template's env sets for a new agent of this
   * scope; undefined when it sets none. Read at agent creation only.
   */
  async resolveRuntime(
    scope: { accountId: string | null; specialty: string },
    tx?: PrismaTransactionClient,
  ): Promise<string | undefined> {
    const defaults = resolveSpecialtyDefaultSet(
      scope.specialty,
      this.specialtyRegistry,
      this.specialtyDefaults,
    );
    if (!defaults) return undefined;
    const merged = await this.resolve(
      (tx ?? this.prisma) as PrismaTransactionClient,
      scope.accountId,
      scope.specialty,
      specialtyDefaultLayer(defaults),
    );
    const value = merged.env.get(RUNTIME_ENV_KEY)?.payload.value;
    return typeof value === "string" ? value : undefined;
  }

  private async resolveSettingItems(
    scope: { accountId: string | null; specialty: string },
    tx?: PrismaTransactionClient,
  ): Promise<MergedTemplateItem[]> {
    const defaults = resolveSpecialtyDefaultSet(
      scope.specialty,
      this.specialtyRegistry,
      this.specialtyDefaults,
    );
    if (!defaults) return [];
    const db = tx ?? this.prisma;
    const merged = await this.resolve(
      db as PrismaTransactionClient,
      scope.accountId,
      scope.specialty,
      specialtyDefaultLayer(defaults),
    );
    return [...merged.setting.values()];
  }

  /**
   * The merged template for a scope, read-only. Undefined for an unknown
   * specialty. Used to label agent-page rows by winning layer.
   */
  async resolveMerged(scope: {
    accountId: string | null;
    specialty: string;
  }): Promise<MergedTemplate | undefined> {
    const defaults = resolveSpecialtyDefaultSet(
      scope.specialty,
      this.specialtyRegistry,
      this.specialtyDefaults,
    );
    if (!defaults) return undefined;
    return this.resolve(
      this.prisma as PrismaTransactionClient,
      scope.accountId,
      scope.specialty,
      specialtyDefaultLayer(defaults),
    );
  }

  /** Set or clear the agent's detach flag (no reconcile). */
  async setDetached(agentId: string, detached: boolean): Promise<void> {
    const { count } = await this.prisma.agent.updateMany({
      where: { id: agentId },
      data: { templateDetached: detached },
    });
    if (count === 0) throw new NotFoundError(`agent ${agentId} not found`);
  }

  /**
   * Reset to template: drops the agent's custom rows (overrides and
   * tombstones) for every key the merged template defines, or just `only`'s
   * key, then reconciles so the template values come back as template rows.
   * Rows for keys the template does not define stay. One transaction.
   */
  async reset(
    agentId: string,
    only?: { kind: AgentTemplateItemKind; key: string },
  ): Promise<TemplateReconcileResult> {
    const out = await this.prisma.$transaction((tx) =>
      this.run(tx, agentId, { only }),
    );
    await this.reportSecrets(out);
    if (!only || only.kind === "phaseMethodology") {
      await this.applyPhases(out, "resetTemplate", only?.key);
    }
    return out.result;
  }

  private async run(
    tx: PrismaTransactionClient,
    agentId: string,
    reset?: { only?: { kind: AgentTemplateItemKind; key: string } },
    opts: RunOptions = {},
  ): Promise<RunOutput> {
    // Serialize concurrent reconciles of the same agent.
    await tx.$queryRaw`SELECT "id" FROM "Agent" WHERE "id" = ${agentId} FOR UPDATE`;
    const agent = await tx.agent.findUnique({
      where: { id: agentId },
      select: { specialty: true, accountId: true, templateDetached: true },
    });
    if (!agent) throw new NotFoundError(`agent ${agentId} not found`);
    if (agent.templateDetached && !opts.ignoreDetached) {
      if (reset) {
        throw new ConflictError(
          `agent ${agentId} is detached from its template; reattach it first`,
        );
      }
      return { result: emptyResult(agentId, "detached") };
    }

    const defaults = resolveSpecialtyDefaultSet(
      agent.specialty,
      this.specialtyRegistry,
      this.specialtyDefaults,
    );
    if (!defaults) {
      console.error(
        `template reconcile: no known type for specialty "${agent.specialty}" (agent ${agentId}) — leaving it untouched`,
      );
      return { result: emptyResult(agentId, "unknown_specialty") };
    }

    const merged = await this.resolve(
      tx,
      agent.accountId,
      agent.specialty,
      specialtyDefaultLayer(defaults),
    );
    if (reset) {
      await this.dropCustomRows(tx, agentId, merged, defaults, reset.only);
    }
    const requirements = await this.requirementsFor(tx, agentId, merged);
    const unresolved = new Set(
      agent.templateDetached
        ? summarizeTemplateSecrets(requirements, opts.effective ?? [])
            .secrets.filter((s) => s.status === "missing")
            .map((s) => `${s.kind}:${s.key}`)
        : [],
    );
    const result = emptyResult(agentId, "reconciled");
    // The kinds that encrypt on write (MCP servers, credential routes, env) go last.
    await this.reconcileTools(tx, agentId, merged, result);
    await this.reconcileMarketplaces(tx, agentId, merged, result);
    await this.reconcilePlugins(tx, agentId, merged, result);
    await this.reconcileCrons(tx, agentId, merged, defaults.crons, result);
    await this.reconcileMcpServers(
      tx,
      agentId,
      agent.accountId,
      merged,
      unresolved,
      result,
    );
    await this.reconcileCredentialRoutes(
      tx,
      agentId,
      agent.accountId,
      merged,
      unresolved,
      result,
    );
    await this.reconcileEnv(tx, agentId, merged, result);
    return {
      result,
      desired: desiredPhases(merged),
      merged,
      defaults,
      requirements,
    };
  }

  /** Reset step: delete custom rows (incl. tombstones) the template defines. */
  private async dropCustomRows(
    tx: PrismaTransactionClient,
    agentId: string,
    merged: MergedTemplate,
    defaults: SpecialtyDefaultSet,
    only?: { kind: AgentTemplateItemKind; key: string },
  ): Promise<void> {
    const keys = (kind: AgentTemplateItemKind, all: Iterable<string>) =>
      [...all].filter((k) => !only || (only.kind === kind && only.key === k));
    const systemNames = new Set(defaults.crons.map((c) => c.name));
    await tx.agentTool.deleteMany({
      where: {
        agentId,
        source: "custom",
        pattern: { in: keys("tool", merged.tool.keys()) },
      },
    });
    await tx.agentMarketplace.deleteMany({
      where: {
        agentId,
        rowSource: "custom",
        name: { in: keys("marketplace", merged.marketplace.keys()) },
      },
    });
    await tx.agentPlugin.deleteMany({
      where: {
        agentId,
        source: "custom",
        name: { in: keys("plugin", merged.plugin.keys()) },
      },
    });
    await tx.agentCronJob.deleteMany({
      where: {
        agentId,
        system: false,
        source: "custom",
        name: {
          in: keys(
            "cron",
            [...merged.cron.keys()].filter((k) => !systemNames.has(k)),
          ),
        },
      },
    });
    await tx.agentMcpServer.deleteMany({
      where: {
        agentId,
        source: "custom",
        name: { in: keys("mcpServer", merged.mcpServer?.keys() ?? []) },
      },
    });
    await tx.agentCredentialRoute.deleteMany({
      where: {
        agentId,
        source: "custom",
        name: {
          in: keys(
            "credentialRoute",
            [...(merged.credentialRoute?.keys() ?? [])].filter(
              (k) => !isPlatformCredentialRouteName(k),
            ),
          ),
        },
      },
    });
    await tx.agentEnv.deleteMany({
      where: {
        agentId,
        source: "custom",
        key: {
          in: keys(
            "env",
            [...merged.env.keys()].filter(
              (k) => !TEMPLATE_ENV_DENYLIST.has(k.toUpperCase()),
            ),
          ),
        },
      },
    });
  }

  /**
   * Loads the account's template for the type and merges it over `base`. No
   * fallback: an account with no template for the type, or no account, gets
   * `base` alone.
   */
  private async resolve(
    tx: PrismaTransactionClient,
    accountId: string | null,
    specialty: string,
    base: TemplateLayerInput,
  ): Promise<MergedTemplate> {
    const templates = accountId
      ? await tx.agentTemplate.findMany({
          where: { accountId, specialty },
          include: { items: { orderBy: TEMPLATE_ITEM_ORDER } },
        })
      : [];
    const layers: TemplateLayerInput[] = [base];
    for (const t of templates) {
      layers.push({
        layer: "account-specialty",
        items: t.items.map((it) => {
          const kind = it.kind as AgentTemplateItemKind;
          return {
            kind,
            key: it.key,
            payload: openTemplateItemPayload(
              kind,
              (it.payload ?? {}) as TemplateItemPayload,
              this.crypto,
            ),
          };
        }),
      });
    }
    return mergeTemplateLayers(layers);
  }

  private async reconcileTools(
    tx: PrismaTransactionClient,
    agentId: string,
    merged: MergedTemplate,
    result: TemplateReconcileResult,
  ): Promise<void> {
    const counts = result.counts.tool;
    const rows = await tx.agentTool.findMany({ where: { agentId } });
    const byPattern = new Map(rows.map((r) => [r.pattern, r]));

    const creates: { pattern: string; enabled: boolean }[] = [];
    const updates: { row: AgentTool; enabled: boolean }[] = [];
    const adopts: AgentTool[] = [];
    for (const item of merged.tool.values()) {
      const enabled = enabledOf(item.payload);
      const row = byPattern.get(item.key);
      if (!row) creates.push({ pattern: item.key, enabled });
      else if (row.source === "template") {
        if (row.enabled !== enabled) updates.push({ row, enabled });
      } else if (row.enabled && enabled) adopts.push(row);
    }
    const orphans = rows.filter(
      (r) => r.source === "template" && !merged.tool.has(r.pattern),
    );

    // Never leave the agent with zero enabled tools.
    const finalEnabled = new Map(rows.map((r) => [r.pattern, r.enabled]));
    for (const c of creates) finalEnabled.set(c.pattern, c.enabled);
    for (const u of updates) finalEnabled.set(u.row.pattern, u.enabled);
    for (const o of orphans) finalEnabled.delete(o.pattern);

    // The Monitor default must not give command execution to an agent whose
    // Bash is off or gone. A default set that lists Monitor without Bash grants
    // it on purpose.
    const monitorAt = creates.findIndex((c) => c.pattern === "Monitor");
    if (
      monitorAt >= 0 &&
      merged.tool.get("Monitor")?.layer === "specialty-default" &&
      merged.tool.has("Bash") &&
      !finalEnabled.get("Bash")
    ) {
      creates.splice(monitorAt, 1);
      finalEnabled.delete("Monitor");
    }
    const anyEnabled = [...finalEnabled.values()].some(Boolean);
    const reducing =
      orphans.length > 0 ||
      updates.some((u) => !u.enabled) ||
      creates.some((c) => !c.enabled);
    const guard = !anyEnabled && reducing;
    result.toolsEmptyGuarded = guard;

    for (const c of creates) {
      if (guard && !c.enabled) continue;
      await tx.agentTool.create({
        data: { agentId, ...c, source: "template" },
      });
      counts.created++;
    }
    for (const u of updates) {
      if (guard && !u.enabled) continue;
      await tx.agentTool.update({
        where: { id: u.row.id },
        data: { enabled: u.enabled },
      });
      counts.updated++;
    }
    for (const row of adopts) {
      await tx.agentTool.update({
        where: { id: row.id },
        data: { source: "template" },
      });
      counts.adopted++;
    }
    if (!guard) {
      for (const row of orphans) {
        await tx.agentTool.delete({ where: { id: row.id } });
        counts.deleted++;
      }
    }
  }

  private async reconcileMarketplaces(
    tx: PrismaTransactionClient,
    agentId: string,
    merged: MergedTemplate,
    result: TemplateReconcileResult,
  ): Promise<void> {
    const counts = result.counts.marketplace ?? zeroCounts();
    result.counts.marketplace = counts;
    const rows = await tx.agentMarketplace.findMany({ where: { agentId } });
    const byName = new Map<string, AgentMarketplace>(
      rows.map((r) => [r.name, r]),
    );
    const service = new AgentMarketplaceService(this.prisma);

    for (const item of merged.marketplace.values()) {
      const source =
        typeof item.payload.source === "string" ? item.payload.source : "";
      const ref =
        typeof item.payload.ref === "string" ? item.payload.ref : null;
      const fromTemplate = { name: item.key, source, ref };
      const row = byName.get(item.key);
      if (!row) {
        await service.addFromTemplate(agentId, fromTemplate, tx);
        counts.created++;
      } else if (row.rowSource === "template") {
        if (row.source !== source || row.ref !== ref || !row.enabled) {
          await service.addFromTemplate(agentId, fromTemplate, tx);
          counts.updated++;
        }
      } else if (!row.enabled) {
        // Tombstone: the user deleted the inherited row; never re-add it.
      } else if (row.source === source && row.ref === ref) {
        await tx.agentMarketplace.update({
          where: { id: row.id },
          data: { rowSource: "template" },
        });
        counts.adopted++;
      } else {
        result.conflicts.push({
          kind: "marketplace",
          key: item.key,
          reason: "marketplace_conflict",
        });
      }
    }
    for (const row of rows) {
      if (row.rowSource === "template" && !merged.marketplace.has(row.name)) {
        await tx.agentMarketplace.delete({ where: { id: row.id } });
        counts.deleted++;
      }
    }
  }

  private async reconcilePlugins(
    tx: PrismaTransactionClient,
    agentId: string,
    merged: MergedTemplate,
    result: TemplateReconcileResult,
  ): Promise<void> {
    const counts = result.counts.plugin;
    const rows = await tx.agentPlugin.findMany({ where: { agentId } });
    const byName = new Map<string, AgentPlugin>(rows.map((r) => [r.name, r]));

    for (const item of merged.plugin.values()) {
      const version = versionOf(item.payload);
      const enabled = enabledOf(item.payload);
      const row = byName.get(item.key);
      if (!row) {
        await tx.agentPlugin.create({
          data: {
            agentId,
            name: item.key,
            version,
            enabled,
            source: "template",
          },
        });
        counts.created++;
      } else if (row.source === "template") {
        if (row.version !== version || row.enabled !== enabled) {
          await tx.agentPlugin.update({
            where: { id: row.id },
            data: { version, enabled },
          });
          counts.updated++;
        }
      } else if (row.enabled && enabled && row.version === version) {
        await tx.agentPlugin.update({
          where: { id: row.id },
          data: { source: "template" },
        });
        counts.adopted++;
      }
    }
    for (const row of rows) {
      if (row.source === "template" && !merged.plugin.has(row.name)) {
        await tx.agentPlugin.delete({ where: { id: row.id } });
        counts.deleted++;
      }
    }
  }

  private async reconcileCrons(
    tx: PrismaTransactionClient,
    agentId: string,
    merged: MergedTemplate,
    systemDefaults: readonly SpecialtyDefaultCron[],
    result: TemplateReconcileResult,
  ): Promise<void> {
    // System crons: the specialty's defaults, with a template override of the
    // same name applied to the default's fields.
    const systemNames = new Set(systemDefaults.map((c) => c.name));
    const systemCrons = systemDefaults.map((def): SpecialtyDefaultCron => {
      const winner = merged.cron.get(def.name);
      if (!winner || winner.layer === "specialty-default") return def;
      const f = cronFieldsOf(winner.payload);
      // An invalid override schedule would land on a required system cron and
      // break scheduling at runtime; keep the specialty default instead.
      if (f.schedule !== undefined && !isValidCron(f.schedule)) {
        result.conflicts.push({
          kind: "cron",
          key: def.name,
          reason: "invalid_cron_schedule",
        });
        return def;
      }
      return {
        name: def.name,
        schedule: f.schedule ?? def.schedule,
        prompt: f.prompt ?? def.prompt,
        silent: f.silent ?? def.silent,
        preCheck: f.preCheck ?? def.preCheck,
        enabled: f.enabled ?? def.enabled,
        parentCron: def.parentCron,
      };
    });
    const existingSystem = await tx.agentCronJob.findMany({
      where: { agentId, system: true },
    });
    result.systemCrons = await applySystemCronDefaults(
      tx,
      agentId,
      systemCrons,
      existingSystem,
    );

    // Template crons: every other merged cron, keyed by name.
    const counts = result.counts.cron;
    const rows = await tx.agentCronJob.findMany({
      where: { agentId, system: false },
      orderBy: { createdAt: "asc" },
    });
    const wanted = new Map<string, MergedTemplateItem>();
    for (const item of merged.cron.values()) {
      if (!systemNames.has(item.key)) wanted.set(item.key, item);
    }

    for (const item of wanted.values()) {
      const fields = cronFieldsOf(item.payload);
      if (
        fields.schedule === undefined ||
        fields.prompt === undefined ||
        !isValidCron(fields.schedule)
      ) {
        result.conflicts.push({
          kind: "cron",
          key: item.key,
          reason: "invalid_cron_schedule",
        });
        continue;
      }
      const named = rows.filter((r) => r.name === item.key);
      const owned = named.find((r) => r.source === "template");
      if (owned) {
        const diff = cronDiff(owned, fields);
        if (Object.keys(diff).length > 0) {
          await tx.agentCronJob.update({ where: { id: owned.id }, data: diff });
          counts.updated++;
        }
        continue;
      }
      if (named.length === 0) {
        await tx.agentCronJob.create({
          data: {
            agentId,
            name: item.key,
            system: false,
            source: "template",
            schedule: fields.schedule,
            prompt: fields.prompt,
            channel: fields.channel ?? null,
            user: fields.user ?? null,
            silent: fields.silent ?? false,
            preCheck: fields.preCheck ?? null,
            enabled: fields.enabled ?? true,
          },
        });
        counts.created++;
        continue;
      }
      // A disabled same-named cron is a tombstone or a user decision.
      if (named.some((r) => !r.enabled)) continue;
      const [only] = named;
      if (
        named.length === 1 &&
        only &&
        only.schedule === fields.schedule &&
        only.prompt === fields.prompt
      ) {
        await tx.agentCronJob.update({
          where: { id: only.id },
          data: { ...cronDiff(only, fields), source: "template" },
        });
        counts.adopted++;
        continue;
      }
      result.conflicts.push({
        kind: "cron",
        key: item.key,
        reason: "cron_name_conflict",
      });
    }

    for (const row of rows) {
      if (
        row.source === "template" &&
        (row.name === null || !wanted.has(row.name))
      ) {
        await tx.agentCronJob.delete({ where: { id: row.id } });
        counts.deleted++;
      }
    }
  }

  private async reconcileEnv(
    tx: PrismaTransactionClient,
    agentId: string,
    merged: MergedTemplate,
    result: TemplateReconcileResult,
  ): Promise<void> {
    const counts = result.counts.env;
    const rows = await tx.agentEnv.findMany({ where: { agentId } });
    const byKey = new Map<string, AgentEnv>(rows.map((r) => [r.key, r]));
    const applied = new Set<string>();

    for (const item of merged.env.values()) {
      if (TEMPLATE_ENV_DENYLIST.has(item.key.toUpperCase())) {
        result.conflicts.push({
          kind: "env",
          key: item.key,
          reason: "denylisted_env_key",
        });
        continue;
      }
      applied.add(item.key);
      const value =
        typeof item.payload.value === "string" ? item.payload.value : "";
      const secret = item.payload.secret === true;
      const row = byKey.get(item.key);
      if (!row) {
        await tx.agentEnv.create({
          data: {
            agentId,
            key: item.key,
            value: this.crypto.encrypt(value),
            secret,
            source: "template",
          },
        });
        counts.created++;
      } else if (row.source === "template") {
        if (
          !row.enabled ||
          row.secret !== secret ||
          this.tryDecrypt(row.value) !== value
        ) {
          await tx.agentEnv.update({
            where: { id: row.id },
            data: { value: this.crypto.encrypt(value), secret, enabled: true },
          });
          counts.updated++;
        }
      } else if (row.enabled && this.tryDecrypt(row.value) === value) {
        await tx.agentEnv.update({
          where: { id: row.id },
          data: { source: "template", secret },
        });
        counts.adopted++;
      }
    }
    // A template row for a runtime-credential name (now denylisted) is never
    // deleted here. It is the bundle copy that runtimes which do not read the
    // record still use, so it is left alone, as for the Slack and
    // task-store tokens.
    for (const row of rows) {
      if (row.source === "template" && !applied.has(row.key)) {
        if (isRuntimeCredentialName(row.key)) continue;
        // Old Slack app rows are moved, never dropped (agent-slack-app.ts).
        if (isSlackAppEnvName(row.key)) continue;
        // Nor is a copy of a name the template still carries but no longer
        // applies (CODEX_API_KEY): skipping the item must not remove it.
        if (
          merged.env.has(row.key) &&
          whereToSetManagedName(row.key) !== null
        ) {
          continue;
        }
        await tx.agentEnv.delete({ where: { id: row.id } });
        counts.deleted++;
      }
    }
  }

  /**
   * CFGUX-10.3: the MCP server pass (see planTemplateMcpServers). Template
   * credentials arrive decrypted from resolve() and are re-encrypted as the
   * row's JSON map; an `oauth` server is created with no connection. A stored
   * item that no longer validates is skipped and logged by name only; an item
   * in `unresolved` (`kind:key`) is skipped and its row left alone.
   */
  private async reconcileMcpServers(
    tx: PrismaTransactionClient,
    agentId: string,
    accountId: string,
    merged: MergedTemplate,
    unresolved: ReadonlySet<string>,
    result: TemplateReconcileResult,
  ): Promise<void> {
    const counts = result.counts.mcpServer ?? zeroCounts();
    result.counts.mcpServer = counts;
    const template = new Map<string, McpServerRowFields>();
    const invalid = new Set<string>();
    for (const item of merged.mcpServer?.values() ?? []) {
      if (unresolved.has(`mcpServer:${item.key}`)) {
        invalid.add(item.key);
        continue;
      }
      try {
        const payload = normalizeMcpServerTemplateItem(item.key, item.payload);
        const want = mcpServerRowFieldsOf({ ...payload });
        // Templates are written by account owners and admins only, so a
        // shared reference carries their approval of this destination.
        template.set(item.key, {
          ...want,
          secretApproval:
            payload.secretScope === "shared" && want.secretHeaders
              ? mcpSecretFingerprint(accountId, {
                  ...want,
                  secretHeaders: want.secretHeaders,
                })
              : null,
        });
      } catch {
        invalid.add(item.key);
        console.error(
          `template reconcile: mcpServer item ${item.key} is not valid (agent ${agentId}); skipped`,
        );
      }
    }
    const rows = await tx.agentMcpServer.findMany({
      where: { agentId },
      include: { oauthConnection: { select: { serverId: true } } },
    });
    const plan = planTemplateMcpServers({
      template,
      rows: rows.map((r) => ({
        ...this.mcpRowState(r),
        oauthConnected: r.oauthConnection !== null,
      })),
      invalid,
    });
    const now = new Date();
    for (const { name, want } of plan.create) {
      await tx.agentMcpServer.create({
        data: {
          agentId,
          name,
          ...this.mcpRowData(want),
          source: "template",
          createdAt: now,
          updatedAt: now,
        },
      });
      counts.created++;
    }
    for (const { id, want } of plan.update) {
      await tx.agentMcpServer.update({
        where: { id },
        data: { ...this.mcpRowData(want), updatedAt: now },
      });
      counts.updated++;
    }
    for (const { id } of plan.adopt) {
      await tx.agentMcpServer.update({
        where: { id },
        data: { source: "template" },
      });
      counts.adopted++;
    }
    for (const { id } of plan.remove) {
      await tx.agentMcpServer.delete({ where: { id } });
      counts.deleted++;
    }
  }

  /** An AgentMcpServer row as the classifier sees it (credentials decrypted). */
  private mcpRowState(row: AgentMcpServer): McpServerRowState {
    let credentials: Record<string, string> = {};
    let credentialsReadable = true;
    if (row.credentialsEncrypted) {
      const plain = this.tryDecrypt(row.credentialsEncrypted);
      try {
        credentials =
          plain === undefined
            ? {}
            : (JSON.parse(plain) as Record<string, string>);
        credentialsReadable = plain !== undefined;
      } catch {
        credentialsReadable = false;
      }
    }
    return {
      id: row.id,
      name: row.name,
      source: row.source,
      transport: row.transport as McpServerRowFields["transport"],
      command: row.command,
      args: row.args,
      url: row.url,
      toolAllowlist: row.toolAllowlist,
      enabled: row.enabled,
      authType: row.authType as McpServerRowFields["authType"],
      builtin: row.builtin === "slack" ? "slack" : null,
      settings: (row.settings ?? null) as McpServerRowFields["settings"],
      credentials,
      credentialsReadable,
      hasSecretHeaders: Boolean(row.secretHeaders),
      ...(row.secretHeaders
        ? {
            secretHeaders:
              row.secretHeaders as unknown as McpServerRowFields["secretHeaders"],
          }
        : {}),
      secretApproval: row.secretApproval,
    };
  }

  /** The row columns for `want`, the credentials encrypted as one JSON map. */
  private mcpRowData(want: McpServerRowFields) {
    const names = Object.keys(want.credentials);
    return {
      transport: want.transport,
      command: want.command,
      args: want.args,
      url: want.url,
      toolAllowlist: want.toolAllowlist,
      enabled: want.enabled,
      authType: want.authType,
      builtin: want.builtin,
      settings: want.settings
        ? ({ ...want.settings } as Prisma.InputJsonObject)
        : Prisma.DbNull,
      credentialsEncrypted:
        names.length > 0
          ? this.crypto.encrypt(JSON.stringify(want.credentials))
          : null,
      credentialKeys: names,
      secretHeaders: want.secretHeaders
        ? ({ ...want.secretHeaders } as unknown as Prisma.InputJsonObject)
        : Prisma.DbNull,
      secretApproval: want.secretApproval ?? null,
    };
  }

  /**
   * CFGUX-10.5: the credential route pass (see planTemplateCredentialRoutes).
   * Template literals arrive decrypted from resolve() and are re-encrypted
   * for the row; a changed literal on a template row is reported in
   * `result.rotated` by key. A stored item that no longer validates is
   * skipped and logged by name only; an item in `unresolved` (`kind:key`) is
   * skipped and its row left alone.
   */
  private async reconcileCredentialRoutes(
    tx: PrismaTransactionClient,
    agentId: string,
    accountId: string,
    merged: MergedTemplate,
    unresolved: ReadonlySet<string>,
    result: TemplateReconcileResult,
  ): Promise<void> {
    const counts = result.counts.credentialRoute ?? zeroCounts();
    result.counts.credentialRoute = counts;
    const template = new Map<string, CredentialRouteRowFields>();
    const invalid = new Set<string>();
    for (const item of merged.credentialRoute?.values() ?? []) {
      if (unresolved.has(`credentialRoute:${item.key}`)) {
        invalid.add(item.key);
        continue;
      }
      try {
        const payload = normalizeTemplateCredentialRoute(
          item.key,
          item.payload,
        );
        const want = credentialRouteRowFieldsOf({ ...payload });
        template.set(item.key, {
          ...want,
          secretApproval:
            "secretScope" in payload &&
            payload.secretScope === "shared" &&
            want.secretName !== undefined
              ? routeSecretFingerprint(accountId, {
                  ...want,
                  secretName: want.secretName,
                })
              : null,
        });
      } catch {
        invalid.add(item.key);
        console.error(
          `template reconcile: credentialRoute item ${item.key} is not valid (agent ${agentId}); skipped`,
        );
      }
    }
    const rows = await tx.agentCredentialRoute.findMany({ where: { agentId } });
    const plan = planTemplateCredentialRoutes({
      template,
      rows: rows.map((r) => this.routeRowState(r)),
      invalid,
    });
    for (const key of plan.npmBlocked ?? []) {
      result.conflicts.push({
        kind: "credentialRoute",
        key,
        reason: "npm_route_exists",
      });
      console.warn(
        `template reconcile: credentialRoute item ${key} not applied (agent ${agentId}): the agent already has another npm route, and can have only one; delete or disable that one to use the template's`,
      );
    }
    const now = new Date();
    for (const { name, want } of plan.create) {
      await tx.agentCredentialRoute.create({
        data: {
          agentId,
          name,
          ...this.routeRowData(want),
          source: "template",
          createdAt: now,
          updatedAt: now,
        },
      });
      counts.created++;
    }
    for (const { id, want } of plan.update) {
      await tx.agentCredentialRoute.update({
        where: { id },
        data: { ...this.routeRowData(want), updatedAt: now },
      });
      counts.updated++;
    }
    for (const { id } of plan.adopt) {
      await tx.agentCredentialRoute.update({
        where: { id },
        data: { source: "template" },
      });
      counts.adopted++;
    }
    for (const { id } of plan.remove) {
      await tx.agentCredentialRoute.delete({ where: { id } });
      counts.deleted++;
    }
    if (plan.rotated.length > 0) {
      result.rotated = [
        ...(result.rotated ?? []),
        ...plan.rotated.map((key) => ({
          kind: "credentialRoute" as const,
          key,
        })),
      ];
    }
  }

  /** An AgentCredentialRoute row as the classifier sees it (literal decrypted). */
  private routeRowState(row: AgentCredentialRoute): CredentialRouteRowState {
    const literal = row.literalEncrypted
      ? this.tryDecrypt(row.literalEncrypted)
      : null;
    return {
      id: row.id,
      name: row.name,
      source: row.source,
      sourceKind: row.sourceKind,
      kind: row.kind as CredentialRouteRowFields["kind"],
      upstream: row.upstream,
      policy: (row.policy ??
        {}) as unknown as CredentialRouteRowFields["policy"],
      enabled: row.enabled,
      literal: literal ?? null,
      literalReadable: literal !== undefined && literal !== null,
      urlEnvVar: row.urlEnvVar,
      tokenEnvVar: row.tokenEnvVar,
      ...(row.sourceKind === "secret" && row.sourceRef !== null
        ? { secretName: row.sourceRef }
        : {}),
      ...(row.sourceKind === GOOGLE_SERVICE_ACCOUNT_SOURCE_KIND &&
      row.sourceRef !== null
        ? { googleServiceAccount: row.sourceRef }
        : {}),
      secretApproval: row.secretApproval,
      ...(row.kind === "npm"
        ? {
            scopes: row.scopes,
            publicUpstream: row.publicUpstream ?? undefined,
          }
        : {}),
    };
  }

  /** The row columns for `want`, the literal encrypted. */
  private routeRowData(want: CredentialRouteRowFields) {
    return {
      kind: want.kind,
      upstream: want.upstream,
      sourceKind: want.googleServiceAccount
        ? GOOGLE_SERVICE_ACCOUNT_SOURCE_KIND
        : want.secretName
          ? "secret"
          : "literal",
      sourceRef: want.googleServiceAccount ?? want.secretName ?? null,
      secretApproval: want.secretApproval ?? null,
      urlEnvVar: want.urlEnvVar ?? null,
      tokenEnvVar: want.tokenEnvVar ?? null,
      scopes: want.scopes ?? [],
      publicUpstream: want.publicUpstream ?? null,
      literalEncrypted:
        want.literal === null ? null : this.crypto.encrypt(want.literal),
      policy: {
        methods: [...want.policy.methods],
        paths: [...want.policy.paths],
        ...(want.policy.rules
          ? { rules: want.policy.rules.map((r) => ({ ...r })) }
          : {}),
      } as Prisma.InputJsonObject,
      enabled: want.enabled,
    };
  }

  /** Decrypted value, or undefined when the stored value does not decrypt. */
  private tryDecrypt(stored: string): string | undefined {
    try {
      return this.crypto.decrypt(stored);
    } catch {
      return undefined;
    }
  }
}
