/**
 * admin/src/admin-ui-model-sign-in.ts
 * The one model sign-in setting: the fields the creation form and the
 * Connections tab share, the tab's card and its write.
 *
 *   POST /admin/agents/:id/model-sign-in
 *
 * Who may save is the agent's configure rule; choosing an account secret is
 * the account owner's (ModelSignInService). A value is read from the form,
 * passed on and dropped: never rendered, logged, redirected or audited.
 */

import type { Context, Hono, MiddlewareHandler } from "hono";
import type { AdminUIEnv } from "./admin-ui.ts";
import { agentSectionPath } from "./admin-ui-pages.ts";
import { escapeHtml } from "./admin-ui-styles.ts";
import { stageConfigAudit } from "./audit-config-detail.ts";
import { ApiError, ForbiddenError } from "./errors.ts";
import {
  activeModelSignIn,
  GATEWAY_BASE_URL_ENV,
  inferModelSignIn,
  MODEL_SIGN_IN_METHODS,
  type ModelSignInDefinition,
  modelSignInDefinition,
  modelSignInUnfit,
  undeliveredByModelSignIn,
} from "./model-sign-in.ts";
import type {
  ModelSignInInput,
  ModelSignInService,
} from "./model-sign-in-service.ts";

/** An account secret a form may offer: its id and name only. */
export interface ModelSignInSecretOption {
  id: string;
  name: string;
}

const HELP = "font-size:12px;color:var(--vos-text-muted);margin:4px 0";

export interface ModelSignInFieldsOptions {
  methods: readonly ModelSignInDefinition[];
  /** The preselected method; "" for none. */
  selected: string;
  /** Account secrets the caller may choose; empty for everyone else. */
  accountSecrets: readonly ModelSignInSecretOption[];
  /** Label of the empty choice. */
  emptyLabel: string;
  /** Methods the agent can save without a new value. */
  haveValue?: ReadonlySet<string>;
}

/** Shows the chosen method's fields; hidden ones are disabled, so not sent. */
const TOGGLE_JS = `var v=this.value,f=this.form;f.querySelectorAll('[data-sign-in-fields]').forEach(function(e){var on=e.getAttribute('data-sign-in-fields')===v;e.hidden=!on;e.disabled=!on})`;

function methodFields(
  method: ModelSignInDefinition,
  opts: ModelSignInFieldsOptions,
): string {
  const on = method.id === opts.selected;
  const kept = opts.haveValue?.has(method.id) === true;
  const id = `model-sign-in-${method.id}`;
  const address =
    method.id === "gateway"
      ? `<div class="form-group">
          <label class="form-label" for="${id}-url">Gateway address</label>
          <input id="${id}-url" name="modelSignInBaseUrl" type="text" class="form-input mono" placeholder="${kept ? "leave blank to keep it" : "https://gateway.example.com"}" />
        </div>`
      : "";
  const value = method.credentialEnv
    ? `<div class="form-group">
          <label class="form-label" for="${id}-value">${method.id === "gateway" ? "Gateway token" : escapeHtml(method.label)}</label>
          <input id="${id}-value" name="modelSignInValue" type="password" class="form-input mono" autocomplete="new-password" placeholder="${escapeHtml(kept ? "leave blank to keep the current value" : method.placeholder)}" />
        </div>`
    : "";
  const shared =
    method.credentialEnv && opts.accountSecrets.length > 0
      ? `<div class="form-group">
          <label class="form-label" for="${id}-secret">Or use an account secret</label>
          <select id="${id}-secret" name="modelSignInSecretId" class="form-input"><option value="">none</option>${opts.accountSecrets
            .map(
              (s) =>
                `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`,
            )
            .join("")}</select>
        </div>`
      : "";
  return `<fieldset data-sign-in-fields="${method.id}"${on ? "" : " hidden disabled"} style="border:0;padding:0;margin:0">
        <p style="${HELP}">${escapeHtml(method.help)}</p>
        ${address}${value}${shared}
      </fieldset>`;
}

/** The method select and each method's own fields, for use inside a form. */
export function renderModelSignInFields(
  opts: ModelSignInFieldsOptions,
): string {
  const options = opts.methods
    .map(
      (m) =>
        `<option value="${m.id}" data-runtime="${m.runtime ?? ""}"${m.id === opts.selected ? " selected" : ""}>${escapeHtml(m.label)}</option>`,
    )
    .join("");
  return `<div class="form-group">
        <label class="form-label" for="modelSignIn">Sign-in method</label>
        <select id="modelSignIn" name="modelSignIn" class="form-input" onchange="${TOGGLE_JS}">
          <option value=""${opts.selected === "" ? " selected" : ""}>${escapeHtml(opts.emptyLabel)}</option>${options}
        </select>
      </div>
      ${opts.methods.map((m) => methodFields(m, opts)).join("\n      ")}`;
}

export interface ModelSignInCardOptions {
  agentId: string;
  /** The stored method; null when never chosen. */
  method: string | null;
  /** The account secret chosen for it. */
  secretName: string | null;
  /** The gateway address that secret may be sent to. */
  approvedUrl: string | null;
  selfHosted: boolean;
  federated: boolean;
  /** Env var names and values (secrets masked). */
  env: Readonly<Record<string, string>>;
  /** Names of the agent's effective secrets by delivery. */
  secrets: ReadonlyArray<{
    name: string;
    delivery: string;
    source: string;
  }>;
  accountSecrets: readonly ModelSignInSecretOption[];
  mayUseAccountSecrets: boolean;
  canManage: boolean;
}

/** The Connections tab's model sign-in card. */
export function renderModelSignInCard(opts: ModelSignInCardOptions): string {
  const runtime = opts.env.SHIPWRIGHT_AGENT_RUNTIME || "claude";
  const names = new Set([
    ...Object.keys(opts.env),
    ...opts.secrets.filter((s) => s.delivery === "exposed").map((s) => s.name),
  ]);
  const fit = {
    runtime,
    selfHosted: opts.selfHosted,
    federated: opts.federated,
  };
  const chosen = activeModelSignIn(opts.method, fit);
  const current =
    chosen ?? modelSignInDefinition(inferModelSignIn({ names, ...fit }));

  const secretPresent =
    opts.secretName !== null &&
    opts.secrets.some((s) => s.name === opts.secretName);
  // The secret is withheld from any address but the one saved with it.
  const redirected =
    opts.method === "gateway" &&
    opts.env[GATEWAY_BASE_URL_ENV] !== (opts.approvedUrl ?? undefined);
  const supplies = (m: ModelSignInDefinition): boolean => {
    const env = m.credentialEnv;
    if (!env) return true;
    if (m.id === opts.method && opts.secretName !== null) {
      return secretPresent && !redirected;
    }
    return (
      names.has(env) ||
      opts.secrets.some((s) => s.name === env && s.source === "agent")
    );
  };
  const haveValue = new Set(
    MODEL_SIGN_IN_METHODS.filter(supplies).map((m) => m.id),
  );
  // An inferred method already works with what the agent has.
  const missing =
    chosen !== undefined &&
    (!supplies(chosen) ||
      (chosen.id === "gateway" && !names.has(GATEWAY_BASE_URL_ENV)));
  const status = !current
    ? "Not set up"
    : `${current.label}${chosen ? "" : " (detected from what the agent has)"}${missing ? ": value missing" : ""}`;
  let from = "";
  if (chosen && opts.secretName !== null) {
    const secret = `<span class="mono">${escapeHtml(opts.secretName)}</span>`;
    let text = `Signs in with account secret ${secret}.`;
    if (!secretPresent) {
      text = `Account secret ${secret} is no longer available to this agent. Choose another one or paste a value.`;
    } else if (redirected) {
      text = `Account secret ${secret} is not delivered: the agent's gateway address is not the one saved with it${opts.approvedUrl ? ` (<span class="mono">${escapeHtml(opts.approvedUrl)}</span>)` : ""}. The account owner or an admin can enter the address and save again.`;
    }
    from = `<p style="${HELP}" data-sign-in-secret>${text}</p>`;
  }
  const left = chosen
    ? undeliveredByModelSignIn(chosen.id).filter((n) => names.has(n))
    : [];
  const undelivered =
    left.length > 0
      ? `<p style="${HELP}" data-sign-in-undelivered>Not delivered while this method is chosen: ${left.map((n) => `<span class="mono">${escapeHtml(n)}</span>`).join(", ")}.</p>`
      : "";
  // A member cannot save over an account secret without replacing it.
  const sharedNote =
    opts.secretName !== null && !opts.mayUseAccountSecrets
      ? `<p style="${HELP}">The account secret was chosen by the account owner. Saving your own value or another method replaces it.</p>`
      : "";
  const form = opts.canManage
    ? `${sharedNote}<form method="POST" action="/admin/agents/${escapeHtml(opts.agentId)}/model-sign-in" id="model-sign-in-form" style="max-width:480px">
      ${renderModelSignInFields({
        methods: MODEL_SIGN_IN_METHODS.filter(
          (m) => modelSignInUnfit(m.id, fit) === null,
        ),
        selected: current?.id ?? "",
        accountSecrets: opts.mayUseAccountSecrets ? opts.accountSecrets : [],
        emptyLabel: "Choose a method",
        haveValue,
      })}
      <button type="submit" class="btn btn-primary">Save sign-in</button>
    </form>`
    : "";
  return `<div class="card" id="model-sign-in">
      <div class="card-title">Model sign-in</div>
      <p style="font-size:13px;margin:0 0 8px" data-sign-in-status>${escapeHtml(status)}</p>
      ${from}${undelivered}${form}
    </div>`;
}

/** The sign-in fields of a submitted form. */
export function modelSignInFromForm(form: FormData): ModelSignInInput | null {
  const text = (name: string): string | undefined => {
    const v = form.get(name);
    return typeof v === "string" && v.trim() !== "" ? v : undefined;
  };
  const method = text("modelSignIn");
  if (method === undefined) return null;
  return {
    method,
    value: text("modelSignInValue"),
    baseUrl: text("modelSignInBaseUrl"),
    secretId: text("modelSignInSecretId"),
  };
}

export interface ModelSignInRouteDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  /** Absent: the route answers 404. */
  service: Pick<ModelSignInService, "save"> | undefined;
  /** The caller may configure the agent. */
  canManageAgent: (c: Context<AdminUIEnv>, agentId: string) => Promise<boolean>;
  accountSecretAccess: (
    c: Context<AdminUIEnv>,
    agentId: string,
  ) => Promise<{ allowed: boolean }>;
}

export function registerModelSignInRoute(
  app: Hono<AdminUIEnv>,
  deps: ModelSignInRouteDeps,
): void {
  app.post("/admin/agents/:id/model-sign-in", deps.requireAuth, async (c) => {
    const agentId = c.req.param("id") ?? "";
    if (!(await deps.canManageAgent(c, agentId))) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!deps.service) return new Response("Not found", { status: 404 });
    const form = await c.req.formData().catch(() => new FormData());
    const back = (error?: string) =>
      c.redirect(
        agentSectionPath(agentId, "connections", error ? { error } : undefined),
        302,
      );
    const input = modelSignInFromForm(form);
    if (!input) return back("Choose a sign-in method.");
    try {
      const { method } = await deps.service.save(agentId, input, {
        mayUseAccountSecrets: (await deps.accountSecretAccess(c, agentId))
          .allowed,
      });
      stageConfigAudit(c, { label: "model sign-in", ids: [method] });
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return new Response(err.message, { status: 403 });
      }
      if (!(err instanceof ApiError) || err.statusCode === 500) throw err;
      return back(err.message);
    }
    return back();
  });
}
