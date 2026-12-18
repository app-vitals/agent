/**
 * admin/src/admin-extension.ts
 *
 * The extension seam between the generic admin platform (admin-boot.ts:
 * agents, envs, crons, tokens, plugins, accounts, provisioning, the admin UI
 * shell and its sweepers) and specialty-specific admin behavior (Shipwright:
 * the coding extension). Mirrors the agent's seam in
 * agent/src/runtime/agent-extension.ts.
 *
 * startAdmin(extensions) resolves every extension once, right after the
 * platform services exist and before any route is mounted, calling each hook
 * across all extensions in ADMIN_EXTENSION_HOOK_ORDER:
 *
 *   serviceIntegrations(env) — optional per-agent service integrations
 *                            (service-integration.ts). Unlike the hooks below
 *                            it takes only env and is resolved BEFORE the
 *                            provisioner is built, since the provisioner and
 *                            agent deletion consume it
 *   services(ctx)          — extra service deps spread into createAdminApp /
 *                            createAdminUIApp (later extensions win)
 *   apiRoutes(ctx)         — API sub-apps, mounted after the platform APIs and
 *                            before the admin UI (so the UI never shadows them)
 *   adminUiRoutes(ctx)     — admin UI sub-apps, mounted after the platform UI
 *   agentDetailCards(ctx)  — extra cards on the agent detail page, each placed
 *                            in the header or in one of the section tabs
 *                            (see AgentDetailCardPlacement)
 *   backgroundPasses(ctx)  — interval loops, started after the platform sweepers
 *   settingsNavItems(ctx)  — extra settings-sidebar entries, each naming the
 *                            section it joins (an unknown section is appended).
 *                            Merged into the nav with mergeSettingsNavItems
 *                            (admin-ui-settings-layout.ts, also exported from
 *                            server.ts with renderSettingsLayout). A throwing
 *                            hook is logged and contributes nothing
 *   toolbarSlot(ctx)       — per-request HTML rendered in the admin navbar
 *                            (e.g. an account selector); see ToolbarSlotResolver
 *   specialtyDefaults(name) — a specialty's default crons/tools/plugins. Like
 *                            serviceIntegrations it needs no context and is
 *                            collected before the services are built; the cron
 *                            reconcile and create-time seeding consult it
 *                            before the built-in specialist type, which remains
 *                            the fallback when no extension returns anything
 *   agentTypes()           — agent types this extension offers in the new-agent
 *                            picker and accepts in POST /admin/agents, for
 *                            types beyond the built-in specialist. Extension
 *                            entries win over a built-in of the same name; a type's
 *                            crons still come from specialtyDefaults(name)
 *   pageHelp(slot)         — a short summary and docs link for one of the
 *                            platform's own pages (page-help.ts), shown in an
 *                            info tooltip beside the page's title. Needs no
 *                            context; the first extension with a valid entry
 *                            for a slot wins, and no entry shows no tooltip
 *
 * openApi() is static (no context): scripts/generate-admin-spec.ts calls it to
 * fold extension routes/schemas into admin/openapi.json without booting.
 *
 * Every hook is optional; no extension (or a hookless one) reproduces the bare
 * platform exactly. This file must not import any coding module — main.ts
 * (the composition root) is the only file that wires a concrete extension in.
 */

export { getSettingsNav } from "./admin-ui-settings-layout.ts";
export {
  SOURCE_LABEL_BUILT_IN,
  SOURCE_LABEL_CUSTOM,
  SOURCE_LABEL_TEMPLATE,
  type SourceLabel,
  sourceLabel,
} from "./agent-source-label.ts";

import type { PoolLike } from "@app-vitals/agent-lib/pool-observability";
import {
  normalizePolicyPath,
  type RoutePolicyRule,
  ruleMatches,
} from "@app-vitals/agent-lib/route-policy";
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import type { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import type { AccountService } from "./accounts.ts";
import type { AdminUIDeps } from "./admin-ui.ts";
import type { AgentCronJobService } from "./agent-cron-jobs.ts";
import type { AgentCronRunService } from "./agent-cron-runs.ts";
import type { AgentEnvService } from "./agent-envs.ts";
import type { AgentGitHubInstallationsService } from "./agent-github-installations.ts";
import type { AgentMemberService } from "./agent-members.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import type { AgentService } from "./agents.ts";
import type { AdminDeps, parseAdminApiKeys } from "./agents-api.ts";
import type { AgentPhaseMethodologyServiceLike } from "./api.ts";
import type { createCallerScopeResolver } from "./caller-scope.ts";
import type { GithubLookupService } from "./github-lookup-repositories.ts";
import type { PageHelp, PageHelpSlot } from "./page-help.ts";
import type { PushService } from "./push-service.ts";
import type { OpenWorkPort } from "./reconcile-open-work.ts";
import type { ServiceIntegration } from "./service-integration.ts";
import type {
  SpecialtyDefaults,
  SpecialtyDefaultsResolver,
} from "./specialty-defaults.ts";
import type {
  SpecialtyOption,
  SpecialtyTypeResolver,
} from "./specialty-types.ts";
import {
  TOOLS_TOKEN_POLICY,
  type ToolsTokenPolicyRule,
} from "./tools-token-policy.ts";

/** The platform services an extension may build on. */
export interface AdminPlatformServices {
  agentService: AgentService;
  agentEnvService: AgentEnvService;
  agentCronJobService: AgentCronJobService;
  agentCronRunService: AgentCronRunService;
  agentGitHubInstallationsService: AgentGitHubInstallationsService;
  agentTokenService: AgentTokenService;
  agentMemberService: AgentMemberService;
  accountService: AccountService;
  callerScopeResolver: ReturnType<typeof createCallerScopeResolver>;
  provisioner: AgentProvisioner;
  /**
   * Lists the repositories the lookup GitHub App can see. Optional so existing
   * extensions (and contexts they build) keep compiling.
   */
  githubLookup?: GithubLookupService;
}

export interface AdminExtensionContextPush {
  service: PushService;
  maxDetail: string;
  vapidPublicKey: string;
}

/** Everything an extension's hooks may need from the platform. */
export interface AdminExtensionContext {
  env: NodeJS.ProcessEnv;
  prisma: PrismaClient;
  sessionSecret: string;
  adminApiKeys: ReturnType<typeof parseAdminApiKeys>;
  /** SHIPWRIGHT_ADMIN_ALLOWED_EMAILS, parsed: operators who see everything. */
  adminAllowedEmails: string[];
  /** The admin UI's public base URL (SHIPWRIGHT_ADMIN_APP_BASE_URL). */
  appBaseUrl: string;
  /** SHIPWRIGHT_ADMIN_TZ, when set: the admin UI's display timezone. */
  timezone?: string;
  /**
   * Per-request display timezone: the signed-in user's saved setting, then
   * the browser `tz` cookie, then the deployment default. Prefer this over
   * the boot-time `timezone` when rendering a page for a request.
   */
  resolveTimezone?: (input: {
    email?: string | undefined;
    cookie?: string | undefined;
  }) => Promise<string>;
  /** Web Push, present only when VAPID is fully configured. */
  push?: AdminExtensionContextPush;
  /** Sentry, present only when SENTRY_DSN is set (as the admin API gets it). */
  sentryClient?: ErrorCapturingClient;
  /** Admin's pg pool (PLO-1.3), for pool-timeout capture context. */
  pool?: PoolLike;
  services: AdminPlatformServices;
}

// Extension sub-apps carry their own Env/Schema generics; Hono's route() is
// generic over them, so the contribution type must accept any.
// biome-ignore lint/suspicious/noExplicitAny: see above
type AnyHono = Hono<any, any, any>;

/** A sub-app mounted on the root at `path` via root.route(path, app). */
export interface AdminRouteContribution {
  path: string;
  app: AnyHono;
}

/** Extra deps merged over the platform's createAdminApp / createAdminUIApp deps. */
export interface AdminExtensionServices {
  api?: Partial<AdminDeps>;
  ui?: Partial<AdminUIDeps>;
  /**
   * Supplies the runtime API's phase-methodology service (GET
   * /agents/:id/config's `phaseMethodology`). Absent from every extension →
   * the runtime app omits the field.
   */
  agentPhaseMethodologyService?: AgentPhaseMethodologyServiceLike;
  /**
   * Supplies the open-work port: removing a repo from an agent (or the
   * GitHub Sync) previews and blocks the open work on it. Absent from
   * every extension → nothing is listed or blocked.
   */
  openWork?: OpenWorkPort;
}

export interface AgentDetailCardContext {
  agentId: string;
  userEmail: string;
  isAdmin: boolean;
  /** The agent's owning account; null for unassigned agents. */
  accountId?: string | null;
  /** The display timezone (IANA name), resolved for this request. */
  timezone?: string;
}

/**
 * Where a card lands on the agent detail page:
 *   header        — above the stat strip, after the page's alerts (default)
 *   environment   — end of the Environment & repos tab
 *   integrations  — end of the Integrations tab
 *   access        — end of the Access & identity tab
 *   policy        — end of the Policy tab
 *   configuration — DEPRECATED alias for "environment" (the old Configuration
 *                   group became Environment & repos); renders there, after
 *                   any card placed in "environment". Use "environment".
 */
export type AgentDetailCardPlacement =
  | "header"
  | "environment"
  | "integrations"
  | "access"
  | "policy"
  | "configuration";

/** The placements a card actually renders in ("configuration" is folded into "environment"). */
export type AgentDetailCardSection = Exclude<
  AgentDetailCardPlacement,
  "configuration"
>;

export const AGENT_DETAIL_CARD_SECTIONS: readonly AgentDetailCardSection[] = [
  "header",
  "environment",
  "integrations",
  "access",
  "policy",
];

/** Maps a slot's placement (default "header") to its rendered section; the deprecated "configuration" maps to "environment". */
export function cardSectionOf(
  placement: AgentDetailCardPlacement | undefined,
): AgentDetailCardSection {
  if (placement === undefined) return "header";
  return placement === "configuration" ? "environment" : placement;
}

/**
 * One extra card on GET /admin/agents/:id. render() returns trusted HTML — the
 * extension escapes its own content. A throwing render omits just that card.
 */
export interface AgentDetailCardSlot {
  name: string;
  /** Defaults to "header". */
  placement?: AgentDetailCardPlacement;
  render(ctx: AgentDetailCardContext): Promise<string>;
}

/** An interval loop registered in startAdmin, never inside an app factory. */
export interface AdminBackgroundPass {
  name: string;
  /** Prefix for the non-fatal failure log: `${logPrefix} tick error:`. */
  logPrefix: string;
  intervalMs: number;
  tick(): Promise<unknown>;
}

export interface AdminOpenApiContributionPlaceAfter {
  paths?: Record<string, string>;
  schemas?: Record<string, string>;
}

/** OpenAPI fragments folded into the admin document (paths use `{param}`). */
export interface AdminOpenApiContribution {
  paths?: Record<string, Record<string, unknown>>;
  schemas?: Record<string, unknown>;
  /**
   * Where new paths/schemas land in the document: contributed key → the key
   * it is inserted directly after (a platform key, or a contributed key placed
   * earlier). New keys without a placement are appended. Lets an extension's
   * routes keep a stable position in the generated document.
   */
  placeAfter?: AdminOpenApiContributionPlaceAfter;
}

/** One settings-sidebar entry contributed by an extension. */
export interface SettingsNavContribution {
  /** Label of the section to join; an unknown label appends a new section. */
  section: string;
  label: string;
  path: string;
  adminOnly?: boolean;
  /** Hidden from account members; admins and owners see it. */
  ownerOnly?: boolean;
}

/** Who a navbar slot is being rendered for (see AdminExtension.toolbarSlot). */
export interface ToolbarSlotRequest {
  email: string;
  isAdmin: boolean;
}

/**
 * Resolves trusted navbar HTML for one request; undefined/"" renders nothing.
 * A throwing resolver is logged and renders nothing.
 */
export type ToolbarSlotResolver = (
  req: ToolbarSlotRequest,
) => Promise<string | undefined> | string | undefined;

export interface AdminExtension {
  name?: string;
  /**
   * Optional, additive: returns a per-request resolver whose HTML is rendered
   * in the admin navbar (e.g. an account selector). Called once at boot; with
   * several extensions the slots are concatenated in order. Absent from every
   * extension → the navbar is unchanged. Not shown for the public audience.
   */
  toolbarSlot?(ctx: AdminExtensionContext): ToolbarSlotResolver | undefined;
  /** See the header: env-only, resolved before the provisioner is built. */
  serviceIntegrations?(env: NodeJS.ProcessEnv): ServiceIntegration[];
  /** See the header: undefined means "no opinion" — the built-in type applies. */
  specialtyDefaults?(specialty: string): SpecialtyDefaults | undefined;
  /** See the header: additive; merged over the built-in types. */
  agentTypes?(): SpecialtyOption[];
  /** See the header: undefined means no tooltip on that page. */
  pageHelp?(slot: PageHelpSlot): PageHelp | undefined;
  services?(ctx: AdminExtensionContext): AdminExtensionServices;
  apiRoutes?(ctx: AdminExtensionContext): AdminRouteContribution[];
  adminUiRoutes?(ctx: AdminExtensionContext): AdminRouteContribution[];
  agentDetailCards?(ctx: AdminExtensionContext): AgentDetailCardSlot[];
  backgroundPasses?(ctx: AdminExtensionContext): AdminBackgroundPass[];
  settingsNavItems?(ctx: AdminExtensionContext): SettingsNavContribution[];
  openApi?(): AdminOpenApiContribution;
  /**
   * Allow/deny decisions for tools-kind agent tokens on routes this extension
   * adds, keyed by method and `{param}` path template (`subpaths` also covers
   * deeper paths). Optional and additive. A route under /agents/** with no declaration is
   * denied for tools tokens; a platform deny cannot be lifted from here. See
   * tools-token-policy.ts.
   */
  toolsTokenPolicy?(): ReadonlyArray<ToolsTokenPolicyRule>;
  /**
   * Routes this extension adds that the agent runtime itself calls with its
   * runtime-kind token, keyed by method and `{param}` path template. Optional
   * and additive. A route under /agents/** that is declared nowhere is denied
   * (default, `enforce`) or only logged (SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE=log). The
   * platform denylist cannot be lifted from here. See tools-token-policy.ts.
   */
  runtimeTokenPolicy?(): ReadonlyArray<RoutePolicyRule>;
}

/** The order resolveAdminExtensions calls the context hooks in. */
export const ADMIN_EXTENSION_HOOK_ORDER: readonly string[] = [
  "services",
  "apiRoutes",
  "adminUiRoutes",
  "agentDetailCards",
  "backgroundPasses",
  "settingsNavItems",
];

export interface ResolvedAdminExtensions {
  apiDeps: Partial<AdminDeps>;
  uiDeps: Partial<AdminUIDeps>;
  agentPhaseMethodologyService?: AgentPhaseMethodologyServiceLike;
  openWork?: OpenWorkPort;
  apiRoutes: AdminRouteContribution[];
  adminUiRoutes: AdminRouteContribution[];
  agentDetailCards: AgentDetailCardSlot[];
  backgroundPasses: AdminBackgroundPass[];
  settingsNavItems: SettingsNavContribution[];
  /** Combined navbar-slot resolver; absent when no extension supplies one. */
  toolbarSlot?: ToolbarSlotResolver;
  /** Every extension's toolsTokenPolicy() rules, concatenated in order. */
  toolsTokenPolicy?: ToolsTokenPolicyRule[];
  /** Every extension's runtimeTokenPolicy() rules, concatenated in order. */
  runtimeTokenPolicy?: RoutePolicyRule[];
}

/**
 * Calls every context hook once, hook by hook (ADMIN_EXTENSION_HOOK_ORDER),
 * each across all extensions in order. Lists concatenate; service deps merge
 * with later extensions winning.
 */
export function resolveAdminExtensions(
  extensions: readonly AdminExtension[],
  ctx: AdminExtensionContext,
): ResolvedAdminExtensions {
  const services = extensions.map((ext) => ext.services?.(ctx) ?? {});
  const collect = <T>(hook: (ext: AdminExtension) => T[] | undefined): T[] =>
    extensions.flatMap((ext) => hook(ext) ?? []);
  const apiRoutes = collect((ext) => ext.apiRoutes?.(ctx));
  const adminUiRoutes = collect((ext) => ext.adminUiRoutes?.(ctx));
  const agentDetailCards = collect((ext) => ext.agentDetailCards?.(ctx));
  const backgroundPasses = collect((ext) => ext.backgroundPasses?.(ctx));
  const settingsNavItems = extensions.flatMap((ext) => {
    try {
      return ext.settingsNavItems?.(ctx) ?? [];
    } catch (err) {
      console.error(
        `[admin] extension "${ext.name ?? "unnamed"}" settingsNavItems failed:`,
        err,
      );
      return [];
    }
  });
  const slotResolvers = extensions.flatMap((ext) => {
    try {
      const r = ext.toolbarSlot?.(ctx);
      return r ? [{ name: ext.name ?? "unnamed", resolve: r }] : [];
    } catch (err) {
      console.error(
        `[admin] extension "${ext.name ?? "unnamed"}" toolbarSlot failed:`,
        err,
      );
      return [];
    }
  });
  const toolbarSlot: ToolbarSlotResolver | undefined =
    slotResolvers.length === 0
      ? undefined
      : async (req) => {
          const parts: string[] = [];
          for (const { name, resolve } of slotResolvers) {
            try {
              const html = await resolve(req);
              if (html) parts.push(html);
            } catch (err) {
              console.error(
                `[admin] extension "${name}" toolbarSlot threw:`,
                err,
              );
            }
          }
          return parts.join("");
        };
  const agentPhaseMethodologyService = services
    .map((s) => s.agentPhaseMethodologyService)
    .filter((svc) => svc !== undefined)
    .at(-1);
  const openWork = services
    .map((s) => s.openWork)
    .filter((port) => port !== undefined)
    .at(-1);
  return {
    ...(agentPhaseMethodologyService ? { agentPhaseMethodologyService } : {}),
    ...(openWork ? { openWork } : {}),
    apiDeps: Object.assign({}, ...services.map((s) => s.api ?? {})),
    uiDeps: Object.assign({}, ...services.map((s) => s.ui ?? {})),
    apiRoutes,
    adminUiRoutes,
    agentDetailCards,
    backgroundPasses,
    settingsNavItems,
    ...(toolbarSlot ? { toolbarSlot } : {}),
    toolsTokenPolicy: extensions.flatMap((ext) => [
      ...(ext.toolsTokenPolicy?.() ?? []),
    ]),
    runtimeTokenPolicy: extensions.flatMap((ext) => [
      ...(ext.runtimeTokenPolicy?.() ?? []),
    ]),
  };
}

/**
 * Merges every extension's static OpenAPI contribution, in order. Placements
 * are included only when some extension declared one.
 */
export function collectOpenApiContributions(
  extensions: readonly AdminExtension[],
): Required<Pick<AdminOpenApiContribution, "paths" | "schemas">> &
  Pick<AdminOpenApiContribution, "placeAfter"> {
  const paths: Record<string, Record<string, unknown>> = {};
  const schemas: Record<string, unknown> = {};
  const pathsAfter: Record<string, string> = {};
  const schemasAfter: Record<string, string> = {};
  for (const ext of extensions) {
    const contribution = ext.openApi?.() ?? {};
    for (const [path, methods] of Object.entries(contribution.paths ?? {})) {
      paths[path] = { ...paths[path], ...methods };
    }
    Object.assign(schemas, contribution.schemas);
    Object.assign(pathsAfter, contribution.placeAfter?.paths);
    Object.assign(schemasAfter, contribution.placeAfter?.schemas);
  }
  const placed =
    Object.keys(pathsAfter).length > 0 || Object.keys(schemasAfter).length > 0;
  return {
    paths,
    schemas,
    ...(placed
      ? { placeAfter: { paths: pathsAfter, schemas: schemasAfter } }
      : {}),
  };
}

/**
 * Merges `extra` into `base` keeping base's key order: an existing key keeps
 * its position (its value merged via `mergeValue`), a new key is inserted
 * right after its `after` anchor or, unplaced, appended. An anchor that is not
 * in the document is a programming error and throws.
 */
function mergeOrdered<V>(
  base: Record<string, V>,
  extra: Record<string, V>,
  after: Record<string, string> | undefined,
  mergeValue: (existing: V, added: V) => V,
): Record<string, V> {
  const keys = Object.keys(base);
  const values: Record<string, V> = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (Object.hasOwn(values, key)) {
      values[key] = mergeValue(values[key] as V, value);
      continue;
    }
    const anchor = after?.[key];
    if (anchor === undefined) {
      keys.push(key);
    } else {
      const at = keys.indexOf(anchor);
      if (at === -1) {
        throw new Error(
          `OpenAPI contribution places "${key}" after unknown "${anchor}"`,
        );
      }
      keys.splice(at + 1, 0, key);
    }
    values[key] = value;
  }
  return Object.fromEntries(keys.map((key) => [key, values[key] as V]));
}

interface OpenApiDocLike {
  paths?: Record<string, Record<string, unknown>>;
  components?: { schemas?: Record<string, unknown> };
}

/**
 * Folds a contribution into an OpenAPI document. An empty contribution returns
 * the input itself, so the generated spec stays byte-identical. Paths merge at
 * the method level (like the runtime/admin merge in generate-admin-spec.ts);
 * new paths and schemas land at their `placeAfter` anchors, else at the end.
 */
export function applyOpenApiContributions<T extends OpenApiDocLike>(
  doc: T,
  contribution: AdminOpenApiContribution,
): T {
  const extraPaths = Object.entries(contribution.paths ?? {});
  const extraSchemas = contribution.schemas ?? {};
  if (extraPaths.length === 0 && Object.keys(extraSchemas).length === 0) {
    return doc;
  }
  const paths = mergeOrdered(
    doc.paths ?? {},
    Object.fromEntries(extraPaths),
    contribution.placeAfter?.paths,
    (existing, added) => ({ ...existing, ...added }),
  );
  const schemas = mergeOrdered(
    doc.components?.schemas ?? {},
    extraSchemas,
    contribution.placeAfter?.schemas,
    (_existing, added) => added,
  );
  return {
    ...doc,
    paths,
    components: { ...(doc.components ?? {}), schemas },
  };
}

/**
 * Collects every extension's service integrations, in extension order. Resolved
 * before the provisioner exists, so it sees only the environment.
 */
export function collectServiceIntegrations(
  extensions: readonly AdminExtension[],
  env: NodeJS.ProcessEnv,
): ServiceIntegration[] {
  return extensions.flatMap((ext) => ext.serviceIntegrations?.(env) ?? []);
}

/**
 * Builds the resolver the cron reconcile and create-time seeding consult
 * before the built-in type. The first extension returning defaults wins; with none
 * registered (or none answering) it returns undefined and the built-in type's
 * tools floor applies.
 */
export function collectSpecialtyDefaults(
  extensions: readonly AdminExtension[],
): SpecialtyDefaultsResolver {
  return (specialty) => {
    for (const ext of extensions) {
      const defaults = ext.specialtyDefaults?.(specialty);
      if (defaults) return defaults;
    }
    return undefined;
  };
}

/**
 * Merges every extension's agentTypes() over the built-in `base`
 * list. Order is base first, then new extension names; on a name collision the
 * extension's entry replaces the base entry in place.
 */
export function mergeAgentTypes(
  base: readonly SpecialtyOption[],
  extensions: readonly AdminExtension[],
): SpecialtyOption[] {
  const byName = new Map(base.map((type) => [type.name, type]));
  for (const ext of extensions) {
    for (const type of ext.agentTypes?.() ?? []) byName.set(type.name, type);
  }
  return [...byName.values()];
}

/**
 * Wraps the registry so the new-agent picker lists extension types and
 * POST /admin/agents accepts them. With no extension declaring agentTypes()
 * the wrapped registry behaves exactly like `registry`.
 */
export function withExtensionAgentTypes(
  registry: SpecialtyTypeResolver,
  extensions: readonly AdminExtension[],
): SpecialtyTypeResolver {
  return {
    getType: (specialty) => registry.getType(specialty),
    tryGetType: (specialty) => registry.tryGetType(specialty),
    listTypes: () => mergeAgentTypes(registry.listTypes(), extensions),
    hasExtensionType: (specialty) =>
      mergeAgentTypes([], extensions).some((type) => type.name === specialty),
  };
}

/** Mounts each contribution on root, in order. */
export function mountRouteContributions(
  root: AnyHono,
  routes: readonly AdminRouteContribution[],
): void {
  for (const { path, app } of routes) {
    root.route(path, app);
  }
}

/**
 * Lists `METHOD /path` for every route in the contributions under /agents/**
 * that matches no tools-token rule (platform table or extension rules), so the
 * tools-token guard would deny it. Middleware (method ALL) is skipped.
 */
export function listUndeclaredToolsRoutes(
  routes: readonly AdminRouteContribution[],
  extensionRules: readonly ToolsTokenPolicyRule[] = [],
): string[] {
  const rules = [...TOOLS_TOKEN_POLICY, ...extensionRules];
  const found = new Set<string>();
  for (const { path: base, app } of routes) {
    for (const r of app.routes) {
      if (r.method === "ALL") continue;
      const full = normalizePolicyPath(
        `${base === "/" ? "" : base}${r.path === "/" ? "" : r.path}` || "/",
      );
      if (!full.startsWith("/agents/")) continue;
      if (rules.some((rule) => ruleMatches(rule, r.method, full))) continue;
      found.add(`${r.method.toUpperCase()} ${full}`);
    }
  }
  return [...found];
}

/** Boot warning for undeclared extension routes; silent when all declared. */
export function warnUndeclaredToolsRoutes(
  routes: readonly AdminRouteContribution[],
  extensionRules: readonly ToolsTokenPolicyRule[] = [],
  warn: (message: string) => void = (m) => console.warn(m),
): string[] {
  const undeclared = listUndeclaredToolsRoutes(routes, extensionRules);
  if (undeclared.length > 0) {
    warn(
      `[token-policy] extension routes with no tools-token rule (denied for tools tokens; declare them in toolsTokenPolicy()): ${undeclared.join(", ")}`,
    );
  }
  return undeclared;
}

export interface BackgroundPassRuntime {
  schedule(fn: () => void, intervalMs: number): unknown;
  log(message: string): void;
  error(...args: unknown[]): void;
}

const defaultRuntime: BackgroundPassRuntime = {
  schedule: (fn, intervalMs) => setInterval(fn, intervalMs),
  log: (message) => console.log(message),
  error: (...args) => console.error(...args),
};

/**
 * Starts each pass on its own interval, same shape as the platform sweepers:
 * a failing tick is logged with the pass's prefix and never throws.
 */
export function startBackgroundPasses(
  passes: readonly AdminBackgroundPass[],
  runtime: BackgroundPassRuntime = defaultRuntime,
): void {
  for (const pass of passes) {
    runtime.schedule(() => {
      pass
        .tick()
        .catch((err) => runtime.error(`${pass.logPrefix} tick error:`, err));
    }, pass.intervalMs);
    runtime.log(
      `[admin] ${pass.name} started (interval: ${pass.intervalMs}ms)`,
    );
  }
}

/** Renders card slots in order; a throwing slot is logged and omitted. */
export async function renderAgentDetailCards(
  slots: readonly AgentDetailCardSlot[],
  ctx: AgentDetailCardContext,
): Promise<string[]> {
  const rendered = await Promise.all(
    slots.map((slot) =>
      slot.render(ctx).catch((err) => {
        console.error(
          `[admin] agent detail card "${slot.name}" failed to render:`,
          err,
        );
        return undefined;
      }),
    ),
  );
  return rendered.filter((html): html is string => html !== undefined);
}

/**
 * Renders the slots (renderAgentDetailCards semantics: in order, a throwing
 * slot omitted) and groups the HTML by section (cardSectionOf: a legacy
 * "configuration" card lands in "environment", after the cards placed there
 * explicitly). Slots whose section is not in `sections` are not rendered: each
 * holds its place as an empty string, so the page lays out exactly as a full
 * render whose cards came back empty.
 */
export async function renderAgentDetailCardSlots(
  slots: readonly AgentDetailCardSlot[],
  ctx: AgentDetailCardContext,
  sections: readonly AgentDetailCardSection[] = AGENT_DETAIL_CARD_SECTIONS,
): Promise<Record<AgentDetailCardSection, string[]>> {
  const at = async (section: AgentDetailCardSection) => {
    const placed = slots.filter(
      (slot) => cardSectionOf(slot.placement) === section,
    );
    if (!sections.includes(section)) return placed.map(() => "");
    // Explicit "environment" cards first, then the deprecated alias.
    const ordered =
      section === "environment"
        ? [
            ...placed.filter((slot) => slot.placement !== "configuration"),
            ...placed.filter((slot) => slot.placement === "configuration"),
          ]
        : placed;
    return renderAgentDetailCards(ordered, ctx);
  };
  const [header, environment, integrations, access, policy] = await Promise.all(
    AGENT_DETAIL_CARD_SECTIONS.map(at),
  );
  return {
    header: header ?? [],
    environment: environment ?? [],
    integrations: integrations ?? [],
    access: access ?? [],
    policy: policy ?? [],
  };
}
