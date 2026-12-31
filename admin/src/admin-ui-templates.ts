/**
 * admin/src/admin-ui-templates.ts
 * GET/POST /admin/settings/templates — the Settings > Templates editor
 * (ATP-2.3). A thin UI over AgentTemplateService (the same service behind the
 * ATP-1.3 /templates API), called directly with the same actor rules: platform
 * admins edit any account's scopes; an account member sees
 * and edits only their own account's scopes; everyone else gets 403. Service
 * errors (denylisted env key, unknown specialty, bad payload) are shown inline.
 *
 * A template belongs to one agent type. The account's old template for all
 * types is offered only while it exists (one that could not be converted), so
 * it can be emptied and deleted; it can never be created here.
 */

import { GOOGLE_SERVICE_ACCOUNT_SOURCE_PREFIX } from "@app-vitals/agent-lib/credential-source";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { accountIdFromScope } from "./account-agent-create.ts";
import type { AccountImageService } from "./account-images.ts";
import type { AccountMemberService } from "./account-members.ts";
import type { AccountService } from "./accounts.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import {
  defaultNpmPolicy,
  ignoredCredentialInput,
} from "./admin-ui-credential-routes.ts";
import {
  isUnknownAccountId,
  selectedSingleAdminAccountId,
} from "./admin-ui-account-selection.ts";
import type { AgentSection } from "./admin-ui-pages.ts";
import type { SettingsNav } from "./admin-ui-settings-layout.ts";
import {
  ADMIN_TEMPLATES_PATH as BASE,
  parseTemplateSection,
  renderTemplatesPage,
  type TemplateItemRow,
  type TemplateScopeOption,
} from "./admin-ui-templates-pages.ts";
import { normalizeTemplateCredentialRoute } from "./agent-template-credential-routes.ts";
import { getTemplateField } from "./agent-template-fields.ts";
import {
  AGENT_TEMPLATE_ITEM_KINDS,
  type AgentTemplateItemKind,
} from "./agent-template-items.ts";
import { resolveSpecialtyDefaultSet } from "./agent-template-merge.ts";
import { templateSecretRefs } from "./agent-template-secrets.ts";
import type {
  AgentTemplateService,
  TemplateActor,
  TemplateItemInput,
  TemplateView,
} from "./agent-templates.ts";
import { stageConfigAudit } from "./audit-config-detail.ts";
import type { CallerScopeResolver } from "./caller-scope.ts";
import { ApiError, ForbiddenError, NotFoundError } from "./errors.ts";
import { SECRET_SOURCE_PREFIX } from "./secret-references.ts";
import type { SecretStoreService } from "./secret-store.ts";
import type { SpecialtyDefaultsResolver } from "./specialty-defaults.ts";
import type { SpecialtyTypeResolver } from "./specialty-types.ts";

/** Maps the phaseMethodology form fields to the item payload (pure). */
export function phaseMethodologyPayloadFromForm(form: FormData): {
  subagentType: string;
} {
  return { subagentType: (form.get("subagentType")?.toString() ?? "").trim() };
}

/**
 * CFGUX-10.6: maps the credentialRoute form fields to the item payload
 * (pure). The credential is a secret reference; a typed value belongs to a new
 * account secret and is never part of the payload. A route saved with a value
 * of its own posts the keep flag, which sends the mask and keeps that value.
 */
export function credentialRoutePayloadFromForm(
  form: FormData,
): Record<string, unknown> {
  const text = (k: string) => form.get(k)?.toString() ?? "";
  const list = (raw: string, sep: RegExp) =>
    raw
      .split(sep)
      .map((v) => v.trim())
      .filter((v) => v !== "");
  const payload: Record<string, unknown> = {
    // `routeKind`: the form's own `kind` field is the template item kind.
    kind: text("routeKind").trim(),
    upstream: text("upstream").trim(),
    policy: {
      methods: list(text("methods"), /[,\s]+/),
      paths: list(text("paths"), /\r?\n/),
    },
    enabled: form.get("enabled") !== null,
  };
  const ref = routeSecretFromForm(form);
  if (ref) {
    payload.credentialSource = `${SECRET_SOURCE_PREFIX}${ref.name}`;
    payload.secretScope = ref.mode === "agent" ? "agent" : "shared";
  } else if (isGoogleMode(form)) {
    payload.credentialSource = `${GOOGLE_SERVICE_ACCOUNT_SOURCE_PREFIX}${text("googleServiceAccount").trim()}`;
  } else if (form.get("keepCredential") !== null) {
    payload.credentialValue = "***";
  }
  if (payload.kind !== "npm") return payload;
  // The form has no method, path or variable fields for npm routes.
  payload.policy = defaultNpmPolicy();
  payload.scopes = list(text("scopes"), /[,\s]+/);
  const publicUpstream = text("publicUpstream").trim();
  if (publicUpstream !== "") payload.publicUpstream = publicUpstream;
  payload.urlEnvVar = null;
  payload.tokenEnvVar = null;
  return payload;
}

/** The form names a Google service account, which has no secret. */
const isGoogleMode = (form: FormData): boolean =>
  form.get("secretMode")?.toString() === "google";

/**
 * The secret a route item names: an existing or new account secret, or one each
 * agent supplies. Null keeps a value already stored on the route.
 */
function routeSecretFromForm(
  form: FormData,
): { mode: "existing" | "new" | "agent"; name: string } | null {
  const text = (k: string) => (form.get(k)?.toString() ?? "").trim();
  const mode = text("secretMode");
  if (mode !== "existing" && mode !== "new" && mode !== "agent") return null;
  return {
    mode,
    name: text(mode === "existing" ? "existingSecret" : "secretName"),
  };
}

/**
 * Why a route item cannot be saved as posted: it carries a value or secret
 * choice the save would drop. The Connections form refuses the same input. The
 * name of the secret the saved item uses is prefilled, so it is not a change.
 */
function ignoredRouteSecretInput(
  form: FormData,
  saved: unknown,
): string | null {
  const [ref] = templateSecretRefs("credentialRoute", saved);
  const current = ref?.name ?? "";
  const mode = routeSecretFromForm(form)?.mode;
  if (mode === "existing" || mode === "new") {
    return ignoredCredentialInput(
      form,
      `${SECRET_SOURCE_PREFIX}${current}`,
      true,
    );
  }
  const names = (k: string) =>
    !["", current].includes((form.get(k)?.toString() ?? "").trim());
  if (isGoogleMode(form)) {
    return (form.get("credentialValue")?.toString() ?? "") !== "" ||
      names("secretName") ||
      names("existingSecret")
      ? "a Google service account route has no secret: clear the secret fields, or choose one of the secret options"
      : null;
  }
  if (mode === "agent") {
    return (form.get("credentialValue")?.toString() ?? "") !== "" ||
      names("existingSecret")
      ? "each agent supplies its own value: clear the credential and the existing secret choice, or choose a new or existing account secret"
      : null;
  }
  if (names("secretName") || names("existingSecret")) {
    return "the value is stored on this route: clear the secret fields, or choose one of the secret options";
  }
  const stored =
    (saved as { credentialValue?: unknown } | undefined)?.credentialValue !==
    undefined;
  if (
    !stored ||
    form.get("keepCredential") === null ||
    (form.get("credentialValue")?.toString() ?? "") !== ""
  ) {
    return "a value can no longer be stored on a route: choose a new or existing account secret, or one each agent supplies";
  }
  return null;
}

/**
 * CFGUX-10.3: maps the mcpServer form fields to the item payload (pure).
 * Fields the transport does not use are dropped so the agent API rules see
 * only what applies; credentials are `NAME=value` lines and settings JSON.
 */
export function mcpServerPayloadFromForm(
  form: FormData,
): Record<string, unknown> {
  const text = (name: string) => (form.get(name)?.toString() ?? "").trim();
  const list = (name: string) =>
    text(name)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "");
  const transport = text("transport");
  const authType = text("authType") || "none";
  const payload: Record<string, unknown> = {
    transport,
    toolAllowlist:
      transport === "builtin"
        ? form
            .getAll("toolAllowlist")
            .flatMap((v) => v.toString().split(/[\r\n,]+/))
            .map((t) => t.trim())
            .filter((t) => t !== "")
        : list("toolAllowlist"),
    enabled: form.get("enabled") !== null,
  };
  if (transport === "stdio") {
    payload.command = text("command") || null;
    payload.args = list("args");
  }
  if (transport === "http") payload.url = text("url") || null;
  if (transport !== "builtin") payload.authType = authType;
  if (transport !== "builtin" && authType === "header") {
    const credentials: Record<string, string> = {};
    for (const line of list("credentials")) {
      const at = line.indexOf("=");
      // A line without "=" is a name with an empty value.
      if (at < 0) credentials[line] = "";
      else credentials[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    // CFGUX-10.4: blank credentials keep the stored set (the mask for every
    // saved name); any text replaces the whole set.
    if (Object.keys(credentials).length === 0) {
      for (const name of form.getAll("keepCredential")) {
        credentials[name.toString()] = "***";
      }
    }
    payload.credentials = credentials;
  }
  if (transport === "builtin" && form.has("allowChannels")) {
    // The built-in Slack form: structured fields (channel ids split on lines
    // or commas; a blank rate limit means the runtime default).
    const ids = (name: string) =>
      text(name)
        .split(/[\r\n,]+/)
        .map((l) => l.trim())
        .filter((l) => l !== "");
    const rate = text("rateLimitPerMin");
    payload.settings = {
      allowChannels: ids("allowChannels"),
      denyChannels: ids("denyChannels"),
      allowBroadcast: form.get("allowBroadcast") !== null,
      rateLimitPerMin: rate === "" ? null : Number(rate),
    };
  } else if (transport === "builtin") {
    const raw = text("settings");
    if (raw !== "") {
      try {
        payload.settings = JSON.parse(raw) as unknown;
      } catch {
        throw new ApiError(422, "settings must be a JSON object");
      }
    }
  }
  return payload;
}

export interface AdminTemplatesRouteDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  templateService: Pick<
    AgentTemplateService,
    "list" | "replace" | "putItem" | "deleteItem" | "delete"
  >;
  callerScopeResolver: CallerScopeResolver;
  /** Needed to tell account owners from plain members; absent = admins only. */
  members?: Pick<AccountMemberService, "getByEmail">;
  /** Settings sidebar nav (SGL-2.2). */
  settingsNav?: SettingsNav;
  /** Optional: without it admins have no account to pick. */
  accounts?: Pick<AccountService, "listWithCounts" | "getWithCounts">;
  /** Navbar account cookie name; the page follows that selection. */
  accountCookieName?: string;
  specialtyRegistry: Pick<SpecialtyTypeResolver, "listTypes" | "tryGetType">;
  /** CFGUX-8.5: the account's images for the image select; absent hides the select. */
  accountImages?: Pick<AccountImageService, "list">;
  /** Extension specialist defaults; falls back to the built-in type. */
  specialtyDefaults?: SpecialtyDefaultsResolver;
  /** Account secrets for credential routes; absent offers per-agent secrets only. */
  secretStore?: Pick<
    SecretStoreService,
    "listAccountSecrets" | "createAccountSecret" | "deleteAccountSecret"
  >;
  /** Offer a Google service account as a route's credential. */
  googleServiceAccounts?: boolean;
  html: (content: string, opts?: { status?: number }) => Response;
}

const NOTICES: Record<string, string> = {
  saved: "Saved.",
  removed: "Item removed.",
  deleted: "Template deleted.",
};

const isKind = (v: string): v is AgentTemplateItemKind =>
  (AGENT_TEMPLATE_ITEM_KINDS as readonly string[]).includes(v);

interface Scope {
  /** The account being edited. */
  accountId: string;
  /** "" = none named. */
  specialty: string;
}

export function registerAdminTemplatesRoutes(
  app: Hono<AdminUIEnv>,
  deps: AdminTemplatesRouteDeps,
): void {
  async function resolveActor(c: Context<AdminUIEnv>): Promise<TemplateActor> {
    if (c.var.isAdmin === true) return { kind: "admin" };
    const accountId = accountIdFromScope(
      await deps.callerScopeResolver(c.var.userEmail, false),
    );
    if (accountId === null || !deps.members) {
      throw new ForbiddenError("Admin or account owner access required");
    }
    const me = await deps.members.getByEmail(c.var.userEmail);
    if (!me || me.role !== "owner" || me.accountId !== accountId) {
      throw new ForbiddenError("Admin or account owner access required");
    }
    return { kind: "account", accountId };
  }

  /** Account members are pinned to their account; naming another is 403. */
  function resolveScope(
    actor: TemplateActor,
    accountId: string,
    specialty: string,
  ): Scope {
    if (actor.kind === "account") {
      if (accountId !== "" && accountId !== actor.accountId) {
        throw new ForbiddenError("cannot manage another account's templates");
      }
      return { accountId: actor.accountId, specialty };
    }
    return { accountId, specialty };
  }

  async function findTemplate(
    actor: TemplateActor,
    scope: Scope,
  ): Promise<TemplateView | undefined> {
    const templates = await deps.templateService.list(actor, {
      ...(scope.accountId !== "" ? { accountId: scope.accountId } : {}),
      ...(scope.specialty !== "" ? { specialty: scope.specialty } : {}),
    });
    return templates.find(
      (t) =>
        (t.accountId ?? "") === scope.accountId &&
        t.specialty === scope.specialty,
    );
  }

  /**
   * An admin edits one account: explicit param (or the form's hidden field),
   * else the navbar cookie, else the first account by name.
   */
  async function defaultedAccount(
    c: Context<AdminUIEnv>,
    actor: TemplateActor,
    requested: string | undefined,
    /** Writes: an unknown named account is a 404, not the first account. */
    strict = false,
  ): Promise<string> {
    if (actor.kind === "account") return requested ?? "";
    if (!deps.accounts) return requested ?? "";
    const accounts = await deps.accounts.listWithCounts();
    if (strict && isUnknownAccountId(accounts, requested)) {
      throw new NotFoundError("account not found");
    }
    return (
      selectedSingleAdminAccountId(
        c,
        accounts,
        deps.accountCookieName,
        requested || undefined,
      ) ?? ""
    );
  }

  async function accountOptions(
    actor: TemplateActor,
  ): Promise<TemplateScopeOption[]> {
    if (actor.kind === "account") {
      const acct = await deps.accounts?.getWithCounts(actor.accountId);
      return [{ value: actor.accountId, label: acct?.name ?? actor.accountId }];
    }
    const accounts = (await deps.accounts?.listWithCounts()) ?? [];
    return accounts.map((a) => ({ value: a.id, label: a.name }));
  }

  /**
   * The types to pick from: the registered ones, the selected one and any
   * other type the account already has a template for.
   */
  function specialtyOptions(
    templates: readonly TemplateView[],
    selected: string,
  ): TemplateScopeOption[] {
    const listed = deps.specialtyRegistry.listTypes();
    const known = new Set(listed.map((t) => t.name));
    const others = [
      selected,
      ...templates.map((t) => t.specialty ?? ""),
    ].filter((name) => name !== "" && !known.has(name));
    return [
      ...listed.map((t) => ({ value: t.name, label: t.displayName })),
      ...[...new Set(others)].sort().map((name) => ({
        value: name,
        label: deps.specialtyRegistry.tryGetType(name)?.displayName ?? name,
      })),
    ];
  }

  /** The type shown when none is named: the default one, else the first. */
  function defaultType(): string {
    const types = deps.specialtyRegistry.listTypes();
    return (types.find((t) => t.isDefault) ?? types[0])?.name ?? "";
  }

  async function renderPage(
    c: Context<AdminUIEnv>,
    actor: TemplateActor,
    requested: Scope,
    flash: {
      error?: string;
      notice?: string;
      status?: number;
      section?: AgentSection;
    } = {},
    override?: string,
  ): Promise<Response> {
    const templates = (
      await deps.templateService.list(
        actor,
        requested.accountId !== "" ? { accountId: requested.accountId } : {},
      )
    ).filter((t) => (t.accountId ?? "") === requested.accountId);
    const scope: Scope =
      requested.specialty === ""
        ? { ...requested, specialty: defaultType() }
        : requested;
    const template = templates.find((t) => t.specialty === scope.specialty);
    const builtinDefaults =
      scope.specialty === ""
        ? undefined
        : resolveSpecialtyDefaultSet(
            scope.specialty,
            deps.specialtyRegistry,
            deps.specialtyDefaults,
          );
    const accountImages =
      deps.accountImages && scope.accountId !== ""
        ? (await deps.accountImages.list(scope.accountId)).map((i) => ({
            id: i.id,
            label: `${i.repository}:${i.tag}`,
            selectable: i.digest !== null,
          }))
        : undefined;
    return deps.html(
      renderTemplatesPage({
        userEmail: c.var.userEmail,
        isAdmin: c.var.isAdmin === true,
        ...(deps.settingsNav ? { nav: deps.settingsNav } : {}),
        accountOptions: await accountOptions(actor),
        specialtyOptions: specialtyOptions(templates, scope.specialty),
        accountId: scope.accountId,
        specialty: scope.specialty,
        items: (template?.items ?? []) as TemplateItemRow[],
        templateExists: template !== undefined,
        ...(accountImages ? { accountImages } : {}),
        ...(deps.secretStore && scope.accountId !== ""
          ? {
              accountSecretNames: (
                await deps.secretStore.listAccountSecrets(scope.accountId)
              ).map((s) => s.name),
            }
          : {}),
        googleServiceAccounts: deps.googleServiceAccounts === true,
        ...(builtinDefaults ? { builtinDefaults } : {}),
        ...(override ? { override } : {}),
        ...(flash.error ? { error: flash.error } : {}),
        ...(flash.notice ? { notice: flash.notice } : {}),
        ...(flash.section ? { section: flash.section } : {}),
      }),
      { status: flash.status ?? 200 },
    );
  }

  const field = (form: FormData, name: string) =>
    (form.get(name)?.toString() ?? "").trim();
  const flag = (form: FormData, name: string) => form.get(name) !== null;
  const orNull = (v: string) => (v === "" ? null : v);

  function itemFromForm(form: FormData): TemplateItemInput {
    const kind = field(form, "kind");
    if (!isKind(kind)) throw new ApiError(422, `unknown item kind ${kind}`);
    const key = field(form, "key");
    switch (kind) {
      case "env":
        return {
          kind,
          key,
          // Not trimmed: a value's whitespace is the user's business.
          payload: {
            value: form.get("value")?.toString() ?? "",
            secret: flag(form, "secret"),
          },
        };
      case "tool":
        return { kind, key, payload: { enabled: flag(form, "enabled") } };
      case "plugin":
        return {
          kind,
          key,
          payload: {
            version: orNull(field(form, "version")),
            enabled: flag(form, "enabled"),
          },
        };
      case "marketplace":
        return {
          kind,
          key,
          payload: {
            source: field(form, "source"),
            ref: orNull(field(form, "ref")),
          },
        };
      case "setting": {
        const raw = form.get("value")?.toString() ?? "";
        // An integer field takes the typed number (NaN or blank fails the
        // registry validation); a text field takes the trimmed string; every other setting is on/off.
        const type = getTemplateField(key)?.type;
        // Services text keeps its leading indentation: only trailing space goes.
        const value =
          key === "services"
            ? raw.trimEnd()
            : type === "list"
              ? raw
                  .split(/\r?\n/)
                  .map((l) => l.trim())
                  .filter((l) => l !== "")
              : type === "integer"
                ? raw.trim() === ""
                  ? Number.NaN
                  : Number(raw)
                : type === "text"
                  ? raw.trim()
                  : raw === "true";
        return { kind, key, payload: { value } };
      }
      case "repo":
      case "member":
        return { kind, key, payload: {} };
      case "mcpServer":
        return { kind, key, payload: mcpServerPayloadFromForm(form) };
      case "credentialRoute":
        return { kind, key, payload: credentialRoutePayloadFromForm(form) };
      case "phaseMethodology":
        return {
          kind,
          key,
          payload: phaseMethodologyPayloadFromForm(form),
        };
      case "cron":
        return {
          kind,
          key,
          payload: {
            schedule: field(form, "schedule"),
            prompt: field(form, "prompt"),
            channel: orNull(field(form, "channel")),
            user: orNull(field(form, "user")),
            preCheck: orNull(field(form, "preCheck")),
            silent: flag(form, "silent"),
            enabled: flag(form, "enabled"),
          },
        };
    }
  }

  /**
   * Runs `write` with the account secret a route item names: an existing one
   * must exist, and a new one is created first and removed if `write` fails.
   * The account is the template's, so the page's owner-or-admin rule applies.
   */
  async function withRouteAccountSecret(
    accountId: string,
    form: FormData,
    item: TemplateItemInput,
    write: () => Promise<void>,
  ): Promise<void> {
    const ref = routeSecretFromForm(form);
    if (!ref || ref.mode === "agent") return write();
    const store = deps.secretStore;
    if (!store || accountId === "") {
      throw new ApiError(422, "account secrets are not available here");
    }
    if (ref.mode === "existing") {
      const secrets = await store.listAccountSecrets(accountId);
      if (!secrets.some((s) => s.name === ref.name)) {
        throw new ApiError(422, `the account has no secret ${ref.name}`);
      }
      return write();
    }
    // Refused input must not leave a secret behind.
    normalizeTemplateCredentialRoute(item.key, item.payload ?? {});
    const secret = await store.createAccountSecret(accountId, {
      name: ref.name,
      // Not trimmed: a value's whitespace is the user's business.
      value: form.get("credentialValue")?.toString() ?? "",
    });
    try {
      await write();
    } catch (err) {
      try {
        await store.deleteAccountSecret(accountId, secret.id);
      } catch (cleanup) {
        // The store refuses a secret the saved template already uses.
        console.warn(
          `templates: kept account secret ${ref.name}: ${errorMessage(cleanup)}`,
        );
      }
      throw err;
    }
  }

  /** Runs a mutation; service errors render inline, success redirects. */
  async function mutate(
    c: Context<AdminUIEnv>,
    notice: string,
    run: (actor: TemplateActor, scope: Scope, form: FormData) => Promise<void>,
  ): Promise<Response> {
    let actor: TemplateActor;
    try {
      actor = await resolveActor(c);
    } catch {
      return new Response("Forbidden", { status: 403 });
    }
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      form = new FormData();
    }
    const requested = {
      accountId: field(form, "accountId"),
      specialty: field(form, "specialty"),
    };
    let scope: Scope;
    try {
      scope = resolveScope(
        actor,
        await defaultedAccount(c, actor, requested.accountId, true),
        requested.specialty,
      );
    } catch (err) {
      if (err instanceof NotFoundError) {
        return new Response("Account not found", { status: 404 });
      }
      return new Response("Forbidden", { status: 403 });
    }
    const section = parseTemplateSection(field(form, "section"));
    try {
      await run(actor, scope, form);
    } catch (err) {
      // 503: no encryption key, so a secret cannot be saved.
      if (
        err instanceof ApiError &&
        (err.statusCode < 500 || err.statusCode === 503)
      ) {
        return renderPage(c, actor, scope, {
          error: err.message,
          status: err.statusCode,
          ...(section ? { section } : {}),
        });
      }
      throw err;
    }
    const qs = new URLSearchParams({
      ...(scope.accountId !== "" ? { accountId: scope.accountId } : {}),
      specialty: scope.specialty,
      notice,
      ...(section ? { section } : {}),
    });
    return c.redirect(`${BASE}?${qs}`, 302);
  }

  app.get(BASE, deps.requireAuth, async (c) => {
    let actor: TemplateActor;
    try {
      actor = await resolveActor(c);
    } catch {
      return new Response("Forbidden", { status: 403 });
    }
    let scope: Scope;
    try {
      scope = resolveScope(
        actor,
        await defaultedAccount(
          c,
          actor,
          c.req.query("account")?.trim() ?? c.req.query("accountId")?.trim(),
        ),
        c.req.query("specialty")?.trim() ?? defaultType(),
      );
    } catch {
      return new Response("Forbidden", { status: 403 });
    }
    const key = c.req.query("notice");
    const section = parseTemplateSection(c.req.query("section"));
    return renderPage(
      c,
      actor,
      scope,
      {
        ...(key && NOTICES[key] ? { notice: NOTICES[key] } : {}),
        ...(section ? { section } : {}),
      },
      c.req.query("override"),
    );
  });

  app.post(`${BASE}/items`, deps.requireAuth, (c) =>
    mutate(c, "saved", async (actor, scope, form) => {
      const item = itemFromForm(form);
      const template = await findTemplate(actor, scope);
      // The image select's "Platform default" and an emptied services editor:
      // the template carries no value, so the item is removed.
      const value = item.payload?.value;
      if (
        item.kind === "setting" &&
        (item.key === "imageId" ||
          item.key === "services" ||
          item.key === "modelSignIn" ||
          getTemplateField(item.key)?.type === "list") &&
        (value === "" || (Array.isArray(value) && value.length === 0))
      ) {
        if (
          template?.items.some(
            (i) => i.kind === "setting" && i.key === item.key,
          )
        ) {
          stageConfigAudit(
            c,
            { keys: [item.kind], ids: [item.key] },
            { targetId: template.id },
          );
          await deps.templateService.deleteItem(
            actor,
            template.id,
            "setting",
            item.key,
          );
        }
        return;
      }
      const isRoute = item.kind === "credentialRoute";
      if (isRoute) {
        // A policy set through the API survives a save from the form.
        const prior = template?.items.find(
          (i) => i.kind === item.kind && i.key === item.key,
        )?.payload as
          | { kind?: unknown; policy?: { rules?: unknown } }
          | undefined;
        const ignored = ignoredRouteSecretInput(form, prior);
        if (ignored) throw new ApiError(422, ignored);
        if (prior?.policy && item.payload && item.payload.kind === prior.kind) {
          if (prior.kind === "npm") item.payload.policy = prior.policy;
          else if (prior.policy.rules !== undefined) {
            // The form edits methods and paths only.
            item.payload.policy = {
              ...(item.payload.policy as object),
              rules: prior.policy.rules,
            };
          }
        }
      }
      const secretName = isRoute ? routeSecretFromForm(form)?.name : undefined;
      stageConfigAudit(
        c,
        {
          keys: [item.kind],
          ids: [item.key, ...(secretName ? [secretName] : [])],
        },
        { targetId: template?.id },
      );
      const write = async () => {
        if (template) {
          const saved = await deps.templateService.putItem(
            actor,
            template.id,
            item,
          );
          stageConfigAudit(c, { rotated: saved.rotated });
        } else {
          const created = await deps.templateService.replace(
            actor,
            {
              accountId: scope.accountId === "" ? null : scope.accountId,
              specialty: scope.specialty === "" ? null : scope.specialty,
            },
            [item],
          );
          stageConfigAudit(c, {}, { targetId: created.template.id });
        }
      };
      if (isRoute) {
        await withRouteAccountSecret(scope.accountId, form, item, write);
      } else {
        await write();
      }
    }),
  );

  app.post(`${BASE}/items/delete`, deps.requireAuth, (c) =>
    mutate(c, "removed", async (actor, scope, form) => {
      const kind = field(form, "kind");
      if (!isKind(kind)) throw new ApiError(422, `unknown item kind ${kind}`);
      const template = await findTemplate(actor, scope);
      if (!template) throw new ApiError(404, "template not found");
      stageConfigAudit(
        c,
        { keys: [kind], ids: [field(form, "key")] },
        { targetId: template.id },
      );
      await deps.templateService.deleteItem(
        actor,
        template.id,
        kind,
        field(form, "key"),
      );
    }),
  );

  app.post(`${BASE}/delete`, deps.requireAuth, (c) =>
    mutate(c, "deleted", async (actor, scope) => {
      const template = await findTemplate(actor, scope);
      if (!template) throw new ApiError(404, "template not found");
      stageConfigAudit(c, {}, { targetId: template.id });
      await deps.templateService.delete(actor, template.id);
    }),
  );
}
