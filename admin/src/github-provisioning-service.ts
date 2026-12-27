/**
 * admin/src/github-provisioning-service.ts
 * GithubProvisioningService — GitHub App manifest-flow / PAT provisioning
 * orchestration for connecting an already-existing agent to GitHub.
 *
 * Extracted out of admin-ui.ts's inline /admin/provision/* handlers (UAP-1.2)
 * so the same logic can be reused by both the legacy provisioning wizard
 * (POST /admin/provision/start GitHub branches, GET
 * /admin/provision/github-app/complete, GET
 * /admin/provision/github-app/installed) and the new per-agent
 * connect-github routes (POST /admin/agents/:id/connect-github, GET
 * .../callback, GET .../installed). Pure extraction — no behavior change.
 *
 * HTTP-specific mechanics (reading/writing the GITHUB_PROVISION_STATE_COOKIE,
 * issuing redirects, rendering HTML) stay in the route handlers; this service
 * owns the GitHub App manifest-flow API calls, the signed provision-state
 * token payload, and the credential side effects (PAT mode writes the runtime
 * credential record, and an env copy only where the agent still needs one,
 * see github-pat-env-copy.ts; GitHub App credentials go to the AgentGitHubApp
 * table).
 *
 * Mirrors SlackProvisioningService's DI/result-union shape exactly
 * (slack-provisioning-service.ts) — see that file's header for the same
 * rationale, applied here to the GitHub side of provisioning.
 */

import { sign, verify } from "hono/jwt";
import type { AdminUIGithubAppClient } from "./admin-ui.ts";
import type { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import type { AgentCronJobService } from "./agent-cron-jobs.ts";
import type { AgentEnvService } from "./agent-envs.ts";
import type {
  AgentGitHubAppPatch,
  AgentGitHubAppService,
  AgentGitHubAppView,
} from "./agent-github-apps.ts";
import type { AgentMarketplaceService } from "./agent-marketplaces.ts";
import type { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import type { AgentService } from "./agents.ts";
import {
  createGithubAppChecker,
  type GithubAppChecker,
  type GithubAppGap,
} from "./github-app-checks.ts";
import { signGithubAppJwt } from "./github-app-jwt.ts";
import { buildAgentAppManifest } from "./github-app-provisioning-client.ts";
import { patEnvCopyBlockers } from "./github-pat-env-copy.ts";

// ─── Constants ────────────────────────────────────────────────────────────────

/** Signed cookie carrying provision state across the GitHub App manifest-flow redirect. */
export const GITHUB_PROVISION_STATE_COOKIE: string = "github_provision_state";
export const GITHUB_PROVISION_STATE_TTL_SECONDS: number = 300; // 5 min

/**
 * GitHub org login name pattern (matches GitHub's own username/org-name
 * rules: alphanumeric, single hyphens, no leading/trailing hyphen, max 39
 * chars). Operator-supplied `githubOrg` is validated against this at every
 * point it's about to be string-interpolated into a github.com redirect
 * URL — an open-redirect/injection boundary, not defensive-for-no-reason.
 */
export const GITHUB_ORG_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]){0,38}$/;

// ─── Types ────────────────────────────────────────────────────────────────────

interface GithubAppProvisionStatePayload {
  agentId: string;
  githubOrg: string;
  /** Manifest flow adds a table row (multi-github-apps 1.10) instead of replacing the primary App. */
  addApp?: boolean;
}

type AddExistingAppResult =
  | { ok: true; app: AgentGitHubAppView; gaps?: GithubAppGap[] }
  | { ok: false; error: string };

type StartPatConnectResult =
  | { ok: true; agentId: string }
  | { ok: false; agentId: string; error: string };

type StartAppManualConnectResult =
  | { ok: true; agentId: string; gaps?: GithubAppGap[] }
  | { ok: false; agentId: string; error: string };

type StartAppAutoConnectResult =
  | {
      ok: true;
      /** Signed JWT to store in the GITHUB_PROVISION_STATE_COOKIE. */
      provisionStateToken: string;
      /** GitHub App manifest-creation form target + hidden manifest field. */
      githubOrg: string;
      manifest: ReturnType<typeof buildAgentAppManifest>;
    }
  | { ok: false; error: string };

type CompleteConnectResult =
  | {
      /** Provision-state cookie missing or invalid/expired — restart the flow. */
      outcome: "invalid_state";
      error: string;
    }
  | {
      /** Valid state but no manifest code param (e.g. user cancelled). Cookie must NOT be cleared by the caller in this case. */
      outcome: "missing_code";
      error: string;
    }
  | {
      /** State cookie belongs to a different agent than the one in the URL. */
      outcome: "agent_mismatch";
      error: string;
    }
  | {
      /** Manifest code exchange with GitHub failed. */
      outcome: "exchange_failed";
      error: string;
    }
  | {
      /** Success — App credentials stored, show the install link next. */
      outcome: "success";
      agentId: string;
      installUrl: string;
      /** Org from the signed provision-state cookie (for enterprise auto-install). */
      githubOrg: string;
      /** True when the App was added as a new table row (no env writes). */
      addApp: boolean;
    };

type CompleteInstalledResult =
  | {
      /** Provision-state cookie missing or invalid/expired — restart the flow. */
      outcome: "invalid_state";
      error: string;
    }
  | {
      /** State cookie belongs to a different agent than the one in the URL. */
      outcome: "agent_mismatch";
      error: string;
    }
  | {
      /** Missing/non-numeric installation_id query param. */
      outcome: "invalid_installation_id";
      error: string;
    }
  | {
      /** Success — installation ID stored, or already stored and left alone. */
      outcome: "success";
      agentId: string;
      /** True when a stored installation ID was kept (an additional-org install). */
      alreadyStored: boolean;
    };

/** The account image whose platform base version is wanted. */
export interface ImageBaseVersionLookup {
  accountId: string;
  imageId: string;
}

interface GithubProvisioningServiceDeps {
  githubAppClient: AdminUIGithubAppClient;
  agentService: Pick<AgentService, "getDetail">;
  /**
   * The env store. PAT connect writes it directly, never through the record
   * mirroring, so removing an env copy leaves the record value. Without
   * `deleteKey` an env copy is overwritten with the new token instead.
   */
  agentEnvService: Pick<AgentEnvService, "patch"> &
    Partial<Pick<AgentEnvService, "deleteKey">>;
  /**
   * The runtime credential record, where a connected PAT is stored. Optional:
   * without it the PAT goes to the env bundle only.
   */
  agentRuntimeCredentialService?: Pick<
    AgentRuntimeCredentialService,
    "set" | "delete"
  >;
  /**
   * The agent's credential routes. Optional: without it no brokered gh or git
   * route is known, so a connected PAT keeps an env copy.
   */
  agentCredentialRouteService?: Pick<AgentCredentialRouteService, "list">;
  /**
   * The platform base version of an agent's account image, when known.
   * Optional: without it such an agent's runtime version is unknown.
   */
  readImageBaseVersion?: (
    target: ImageBaseVersionLookup,
  ) => Promise<string | null>;
  /**
   * The AgentGitHubApp table: App credentials are written here, and the
   * stored installation id / slug are read from it.
   */
  agentGitHubAppService: Pick<
    AgentGitHubAppService,
    "getPrimary" | "applyAppPatch" | "create"
  >;
  /**
   * Optional: the agent's marketplaces, whose GitHub sources a pasted App
   * should reach. Absent, only the agent's repos are checked.
   */
  agentMarketplaceService?: Pick<AgentMarketplaceService, "list">;
  /** Test seams for checking a pasted App against GitHub (default: real API). */
  fetchFn?: typeof fetch;
  githubApiBase?: string;
  agentCronJobService: Pick<AgentCronJobService, "reconcileSystemCrons">;
  sessionSecret: string;
  appBaseUrl: string;
  /** Env var keys that must be stored as secrets — mirrors SECRET_ENV_VARS. */
  secretEnvVars: Set<string>;
  /**
   * Optional: resolves the template's provisioning settings for an agent's
   * account and specialty (AgentTemplateReconcileService.resolveProvisioningSettings).
   * Absent, the manifest keeps the default (no workflows permission, actions stays read).
   */
  resolveProvisioningSettings?: (scope: {
    accountId: string | null;
    specialty: string;
  }) => Promise<{ githubAppWorkflows?: boolean; githubAppActions?: boolean }>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Unknown error.";
}

// ─── Validation helpers ─────────────────────────────────────────────────────

function isNumericId(value: string | undefined): value is string {
  return Boolean(value) && /^\d+$/.test(value as string);
}

/** Validates a pasted GitHub App ID (numeric string). */
function isValidGithubAppId(value: string | undefined): value is string {
  return isNumericId(value);
}

/** Validates a pasted GitHub App Installation ID (numeric string). */
function isValidGithubAppInstallationId(
  value: string | undefined,
): value is string {
  return isNumericId(value);
}

/** GitHub App slugs: alphanumerics and hyphens, max 39 chars (like logins). */
function isValidGithubAppSlug(value: string | undefined): value is string {
  return (
    Boolean(value) &&
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(value as string)
  );
}

const INVALID_PRIVATE_KEY_ERROR =
  "GitHub App Private Key must be a valid PEM-encoded key.";

/** Validates a pasted GitHub App private key (PEM-encoded). */
function isValidGithubAppPrivateKey(
  value: string | undefined,
): value is string {
  return Boolean(value?.includes("BEGIN") && value.includes("PRIVATE KEY"));
}

// ─── Service ──────────────────────────────────────────────────────────────────

export class GithubProvisioningService {
  /** Warns about a pasted App's gaps; never throws. */
  private readonly checkApp: GithubAppChecker;

  constructor(private readonly deps: GithubProvisioningServiceDeps) {
    this.checkApp = createGithubAppChecker({
      agentService: deps.agentService,
      agentMarketplaceService: deps.agentMarketplaceService,
      fetchFn: deps.fetchFn,
      apiBase: deps.githubApiBase,
    });
  }

  // ── PAT mode ────────────────────────────────────────────────────────────

  /**
   * Stores the PAT in the runtime credential record — no GitHub API call. An
   * older env copy is removed when the agent no longer needs one; otherwise
   * the env holds the new token too (github-pat-env-copy.ts).
   */
  async startPatConnect(
    agentId: string,
    ghPat: string | undefined,
  ): Promise<StartPatConnectResult> {
    if (!ghPat) {
      return {
        ok: false,
        agentId,
        error: "GitHub Personal Access Token is required.",
      };
    }

    const agent = await this.deps.agentService.getDetail(agentId);
    if (!agent) {
      return { ok: false, agentId, error: "Agent not found." };
    }

    const record = this.deps.agentRuntimeCredentialService;
    // Record first: the runtime reads it before the env, so a failure below
    // never leaves the previous token in force.
    await record?.set(agentId, { GH_TOKEN: ghPat });

    const env = this.deps.agentEnvService;
    if (record && env.deleteKey && (await this.envCopyRedundant(agent))) {
      await env.deleteKey(agentId, "GH_TOKEN");
    } else {
      await env.patch(agentId, { GH_TOKEN: ghPat }, this.deps.secretEnvVars);
    }

    return { ok: true, agentId };
  }

  /**
   * Whether the agent works from the record alone. False when that cannot be
   * established (the failure is logged without details), so the env copy is
   * kept.
   */
  private async envCopyRedundant(agent: {
    id: string;
    selfHosted: boolean;
    accountId?: string | null;
    imageId?: string | null;
  }): Promise<boolean> {
    const routes = this.deps.agentCredentialRouteService;
    if (!routes) return false;
    try {
      const { accountId, imageId } = agent;
      const platformBaseVersion =
        accountId && imageId && this.deps.readImageBaseVersion
          ? await this.deps.readImageBaseVersion({ accountId, imageId })
          : null;
      const blockers = patEnvCopyBlockers({
        selfHosted: agent.selfHosted,
        imageId: imageId ?? null,
        platformBaseVersion,
        routes: await routes.list(agent.id),
      });
      return blockers.length === 0;
    } catch {
      console.error(
        "[github-provisioning] could not tell whether the agent still needs an env copy of its PAT; keeping one",
      );
      return false;
    }
  }

  // ── App table access ────────────────────────────────────────────────────

  /** Writes App credentials to the AgentGitHubApp table. */
  private async storeApp(
    agentId: string,
    patch: AgentGitHubAppPatch,
  ): Promise<void> {
    await this.deps.agentGitHubAppService.applyAppPatch(agentId, patch);
  }

  /** The stored App slug and installation id of the agent's primary App. */
  private async readStoredApp(
    agentId: string,
  ): Promise<{ slug: string | undefined; installationId: string | undefined }> {
    const primary = await this.deps.agentGitHubAppService.getPrimary(agentId);
    return {
      slug: primary?.slug ?? undefined,
      installationId: primary?.installationId ?? undefined,
    };
  }

  // ── Add an existing App (multi-github-apps 1.10) ────────────────────────

  /**
   * Adds an App the operator already created: validates the fields (the key
   * must be able to sign an app JWT), appends a table row (priority last),
   * then checks the App against GitHub. Gaps, a rejected key included, are
   * returned as warnings and never undo the add.
   */
  async addExistingApp(
    agentId: string,
    fields: {
      appId: string | undefined;
      slug: string | undefined;
      privateKey: string | undefined;
      installationId?: string | undefined;
    },
  ): Promise<AddExistingAppResult> {
    const create = this.deps.agentGitHubAppService.create.bind(
      this.deps.agentGitHubAppService,
    );
    const appId = fields.appId?.trim();
    const slug = fields.slug?.trim() || undefined;
    const installationId = fields.installationId?.trim() || undefined;
    const privateKey = fields.privateKey?.trim();
    if (!isValidGithubAppId(appId)) {
      return { ok: false, error: "GitHub App ID must be a numeric value." };
    }
    if (slug !== undefined && !isValidGithubAppSlug(slug)) {
      return { ok: false, error: "GitHub App slug is malformed." };
    }
    if (
      installationId !== undefined &&
      !isValidGithubAppInstallationId(installationId)
    ) {
      return {
        ok: false,
        error: "GitHub App Installation ID must be a numeric value.",
      };
    }
    if (!isValidGithubAppPrivateKey(privateKey)) {
      return {
        ok: false,
        error: INVALID_PRIVATE_KEY_ERROR,
      };
    }
    if (!(await this.deps.agentService.getDetail(agentId))) {
      return { ok: false, error: "Agent not found." };
    }
    try {
      signGithubAppJwt({ appId, privateKey });
    } catch {
      return { ok: false, error: INVALID_PRIVATE_KEY_ERROR };
    }
    let app: AgentGitHubAppView;
    try {
      app = await create(agentId, {
        appId,
        privateKey,
        ...(slug !== undefined && { slug }),
        ...(installationId !== undefined && { installationId }),
      });
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
    const gaps = await this.checkApp(agentId, {
      appId,
      privateKey,
      installationId,
    });
    return { ok: true, app, gaps };
  }

  // ── App manual-paste mode ───────────────────────────────────────────────

  /**
   * Stores the App id / installation id / private key directly in the
   * AgentGitHubApp table, then checks the App against GitHub and returns any
   * gaps as warnings. Mirrors the ghAuthMode=app + ghAppMode=manual branch
   * of the legacy POST /admin/provision/start handler.
   */
  async startAppManualConnect(
    agentId: string,
    fields: {
      ghAppId: string | undefined;
      ghAppInstallationId: string | undefined;
      ghAppPrivateKey: string | undefined;
    },
  ): Promise<StartAppManualConnectResult> {
    if (!isValidGithubAppId(fields.ghAppId)) {
      return {
        ok: false,
        agentId,
        error: "GitHub App ID must be a numeric value.",
      };
    }
    if (!isValidGithubAppInstallationId(fields.ghAppInstallationId)) {
      return {
        ok: false,
        agentId,
        error: "GitHub App Installation ID must be a numeric value.",
      };
    }
    if (!isValidGithubAppPrivateKey(fields.ghAppPrivateKey)) {
      return {
        ok: false,
        agentId,
        error: INVALID_PRIVATE_KEY_ERROR,
      };
    }

    const agent = await this.deps.agentService.getDetail(agentId);
    if (!agent) {
      return { ok: false, agentId, error: "Agent not found." };
    }

    await this.storeApp(agentId, {
      appId: fields.ghAppId,
      installationId: fields.ghAppInstallationId,
      privateKey: fields.ghAppPrivateKey,
    });
    const gaps = await this.checkApp(agentId, {
      appId: fields.ghAppId,
      privateKey: fields.ghAppPrivateKey,
      installationId: fields.ghAppInstallationId,
    });

    return { ok: true, agentId, gaps };
  }

  // ── App auto-provision (manifest flow) mode ─────────────────────────────

  /**
   * Signs a provision-state token (for the GITHUB_PROVISION_STATE_COOKIE)
   * carrying `agentId` + `githubOrg`. Exposed so the legacy wizard can fold
   * this into its own combined Slack+GitHub provision-state cookie via
   * `extra` on SlackProvisioningService.signProvisionState() instead, while
   * still using the same payload shape this service's completeConnect() /
   * completeInstalled() below expect.
   */
  async signProvisionState(
    agentId: string,
    githubOrg: string,
    opts?: { addApp?: boolean },
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return sign(
      {
        agentId,
        githubOrg,
        ...(opts?.addApp ? { addApp: true } : {}),
        iat: now,
        exp: now + GITHUB_PROVISION_STATE_TTL_SECONDS,
      },
      this.deps.sessionSecret,
      "HS256",
    );
  }

  /**
   * Builds the GitHub App manifest for `agentId` targeting `githubOrg`, and
   * returns a signed provision-state token (for the
   * GITHUB_PROVISION_STATE_COOKIE) plus the manifest for the auto-submitting
   * redirect page. Mirrors the ghAuthMode=app + ghAppMode=auto branch of the
   * legacy POST /admin/provision/start handler.
   *
   * `redirectUri`/`setupUrl` are supplied by the caller so both the legacy
   * wizard (targeting /admin/provision/github-app/*) and the new per-agent
   * routes (targeting /admin/agents/:id/connect-github/*) can reuse this
   * same manifest-building logic while pointing GitHub at different URLs.
   */
  async startAppAutoConnect(
    agentId: string,
    githubOrg: string | undefined,
    urls: { redirectUri: string; setupUrl: string },
    opts?: { public?: boolean; addApp?: boolean; appName?: string },
  ): Promise<StartAppAutoConnectResult> {
    if (!githubOrg || !GITHUB_ORG_PATTERN.test(githubOrg)) {
      return {
        ok: false,
        error: "GitHub org must be a valid GitHub organization name.",
      };
    }

    const agent = await this.deps.agentService.getDetail(agentId);
    if (!agent) {
      return { ok: false, error: "Agent not found." };
    }

    const appName = opts?.appName?.trim() || agent.name;
    if (appName.length > 34) {
      return { ok: false, error: "App name must be 34 characters or fewer." };
    }
    const provisionStateToken = await this.signProvisionState(
      agentId,
      githubOrg,
      { addApp: opts?.addApp === true },
    );
    const manifest = buildAgentAppManifest(appName, {
      redirectUri: urls.redirectUri,
      setupUrl: urls.setupUrl,
      public: opts?.public,
      ...(await this.resolvePermissionSettings(agent)),
    });

    return { ok: true, provisionStateToken, githubOrg, manifest };
  }

  /**
   * The template's optional permission settings for this agent (workflows
   * write, actions write). A detached agent, a missing resolver or any
   * failure gives the defaults (both false); a failure is logged without
   * values.
   */
  private async resolvePermissionSettings(agent: {
    accountId?: string | null;
    specialty: string;
    templateDetached?: boolean;
  }): Promise<{ workflows: boolean; actions: boolean }> {
    const off = { workflows: false, actions: false };
    const resolve = this.deps.resolveProvisioningSettings;
    if (!resolve || agent.templateDetached === true) return off;
    try {
      const settings = await resolve({
        accountId: agent.accountId ?? null,
        specialty: agent.specialty,
      });
      return {
        workflows: settings.githubAppWorkflows === true,
        actions: settings.githubAppActions === true,
      };
    } catch {
      console.error(
        "[github-provisioning] could not resolve template provisioning settings; using defaults",
      );
      return off;
    }
  }

  /**
   * Verifies the provision-state token payload shape (agentId + githubOrg).
   * Exposed so route handlers can additionally check the state's agentId
   * matches the :id URL param before calling completeConnect()/
   * completeInstalled() below.
   */
  async readProvisionState(
    rawStateCookie: string | undefined,
  ): Promise<
    | { ok: true; state: GithubAppProvisionStatePayload }
    | { ok: false; error: string }
  > {
    if (!rawStateCookie) {
      return {
        ok: false,
        error:
          "Provision session expired or missing. Please start the provisioning flow again.",
      };
    }
    try {
      const payload = (await verify(
        rawStateCookie,
        this.deps.sessionSecret,
        "HS256",
      )) as Record<string, unknown>;
      if (
        typeof payload.agentId !== "string" ||
        typeof payload.githubOrg !== "string" ||
        !GITHUB_ORG_PATTERN.test(payload.githubOrg)
      ) {
        throw new Error("invalid payload shape");
      }
      return {
        ok: true,
        state: {
          agentId: payload.agentId,
          githubOrg: payload.githubOrg,
          ...(payload.addApp === true ? { addApp: true } : {}),
        },
      };
    } catch {
      return {
        ok: false,
        error:
          "Provision session expired or invalid. Please start the provisioning flow again.",
      };
    }
  }

  /**
   * Verifies the provision-state token, exchanges the manifest `code` for App
   * credentials, and stores the App id + private key. Mirrors the
   * legacy GET /admin/provision/github-app/complete handler exactly.
   *
   * `expectedAgentId`, when provided, is checked against the state's agentId
   * (per-agent connect-github routes pass the :id URL param here) —
   * "agent_mismatch" is returned rather than proceeding cross-agent. The
   * legacy wizard route (no per-agent scoping) omits it.
   *
   * `installUrl` slug interpolation stays here (not the route) — it's a
   * business decision about the exchange result shape, not HTTP mechanics.
   */
  async completeConnect(
    rawStateCookie: string | undefined,
    code: string | undefined,
    expectedAgentId?: string,
  ): Promise<CompleteConnectResult> {
    const stateResult = await this.readProvisionState(rawStateCookie);
    if (!stateResult.ok) {
      return { outcome: "invalid_state", error: stateResult.error };
    }
    const state = stateResult.state;

    if (expectedAgentId !== undefined && state.agentId !== expectedAgentId) {
      return {
        outcome: "agent_mismatch",
        error: "Provision session does not match this agent.",
      };
    }

    if (!code) {
      return {
        outcome: "missing_code",
        error:
          "GitHub did not return a manifest code. Please restart the provisioning flow from the beginning.",
      };
    }

    let exchangeResult: {
      appId: string;
      slug: string;
      pem: string;
      clientId: string;
      clientSecret: string;
    };
    try {
      exchangeResult =
        await this.deps.githubAppClient.exchangeManifestCode(code);
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : "Unknown error exchanging GitHub App manifest code.";
      return {
        outcome: "exchange_failed",
        error: `GitHub App creation failed: ${msg}`,
      };
    }

    if (state.addApp) {
      // Add flow: a new table row appended last.
      try {
        await this.deps.agentGitHubAppService.create(state.agentId, {
          appId: exchangeResult.appId,
          slug: exchangeResult.slug,
          clientId: exchangeResult.clientId,
          clientSecret: exchangeResult.clientSecret,
          privateKey: exchangeResult.pem,
        });
      } catch (err) {
        return {
          outcome: "exchange_failed",
          error: `GitHub App was created but could not be saved: ${errorMessage(err)}`,
        };
      }
    } else {
      await this.storeApp(state.agentId, {
        appId: exchangeResult.appId,
        privateKey: exchangeResult.pem,
        clientId: exchangeResult.clientId,
        clientSecret: exchangeResult.clientSecret,
        slug: exchangeResult.slug,
      });
    }

    return {
      outcome: "success",
      agentId: state.agentId,
      installUrl: `https://github.com/apps/${exchangeResult.slug}/installations/new`,
      githubOrg: state.githubOrg,
      addApp: state.addApp === true,
    };
  }

  /**
   * Verifies the provision-state token, stores the installation id, and
   * reconciles system crons (best-effort, non-fatal — mirrors
   * SlackProvisioningService.saveAppToken()'s parity call). Mirrors the
   * legacy GET /admin/provision/github-app/installed handler's env write
   * exactly, with the cron reconcile added on top (UAP-1.4).
   * `expectedAgentId` behaves as in completeConnect() above.
   */
  async completeInstalled(
    rawStateCookie: string | undefined,
    installationId: string | undefined,
    expectedAgentId?: string,
  ): Promise<CompleteInstalledResult> {
    // Additional-org installs ("Add another org") set no provision-state
    // cookie, so once an installation ID is stored the callback needs no
    // session: validate the ID and acknowledge without consulting the cookie
    // or writing anything. First installs still require the state cookie.
    if (expectedAgentId !== undefined) {
      const existing = (await this.readStoredApp(expectedAgentId))
        .installationId;
      if (existing) {
        if (!isNumericId(installationId)) {
          return {
            outcome: "invalid_installation_id",
            error:
              "GitHub did not return a valid installation ID. Please restart the provisioning flow from the beginning.",
          };
        }
        return {
          outcome: "success",
          agentId: expectedAgentId,
          alreadyStored: true,
        };
      }
    }

    const stateResult = await this.readProvisionState(rawStateCookie);
    if (!stateResult.ok) {
      return { outcome: "invalid_state", error: stateResult.error };
    }
    const state = stateResult.state;

    if (expectedAgentId !== undefined && state.agentId !== expectedAgentId) {
      return {
        outcome: "agent_mismatch",
        error: "Provision session does not match this agent.",
      };
    }

    if (!isNumericId(installationId)) {
      return {
        outcome: "invalid_installation_id",
        error:
          "GitHub did not return a valid installation ID. Please restart the provisioning flow from the beginning.",
      };
    }

    // A stored installation ID is left alone: additional-org installs of a
    // public App also land here, and overwriting would repoint the agent at
    // the newly added org. Only a first install stores its ID.
    const alreadyStored = Boolean(
      (await this.readStoredApp(state.agentId)).installationId,
    );
    if (!alreadyStored) {
      await this.storeApp(state.agentId, {
        installationId,
      });
    }

    // Best-effort, mirroring the same call at agent boot (agent/src/index.ts)
    // and SlackProvisioningService.saveAppToken()'s parity call.
    // reconcileSystemCrons is a full three-pass reconcile, so a second run is
    // a no-op — and failing here would strand the operator next to a live
    // agent whose GitHub App install otherwise succeeded.
    try {
      await this.deps.agentCronJobService.reconcileSystemCrons(state.agentId);
    } catch (err) {
      console.error(
        "[github-provisioning-service] failed to reconcile system crons (non-fatal):",
        err,
      );
    }

    return { outcome: "success", agentId: state.agentId, alreadyStored };
  }

  /**
   * Builds the GitHub install URL for adding another org to the agent's App.
   * The slug comes from the stored App and is validated before interpolation.
   */
  async getAddOrgUrl(
    agentId: string,
  ): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    const { slug } = await this.readStoredApp(agentId);
    if (!slug) {
      return {
        ok: false,
        error:
          "The App has no slug — add another org from the App's GitHub install page (see docs/configuration-agent.md).",
      };
    }
    if (!isValidGithubAppSlug(slug)) {
      return {
        ok: false,
        error: "The stored App slug is not a valid GitHub App slug.",
      };
    }
    return {
      ok: true,
      url: `https://github.com/apps/${slug}/installations/new`,
    };
  }
}
