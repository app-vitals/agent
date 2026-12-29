/**
 * agent/src/runtime/github-installations.ts
 *
 * GitHub App installation discovery and selection. discoverInstallations()
 * lists every installation of the App (App JWT only, paginated);
 * selectInstallations() is a pure function that narrows that list to the
 * installations this agent should use. Built for dependency injection
 * (injected fetchFn) so it's testable without a live GitHub App.
 */

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import { type Clock, SystemClock } from "./clock.ts";
import { type FetchFn, GitHubTokenManager } from "./github-app-auth.ts";
import {
  RepoLimitError,
  type RepoLimits,
  repositoryNamesFor,
} from "./github-token-repo-limits.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface DiscoveredInstallation {
  id: number;
  /** Account login that owns the installation (org or user). */
  owner: string;
  /** Non-null when GitHub has suspended the installation. */
  suspendedAt: string | null;
}

type DiscoveryResult =
  | { ok: true; installations: DiscoveredInstallation[] }
  | { ok: false; error: string };

interface SelectedInstallation {
  id: number;
  /** null only for a pinned id GitHub did not return from discovery. */
  owner: string | null;
  suspended: boolean;
  pinned: boolean;
}

interface InstallationSelection {
  installations: SelectedInstallation[];
  /** The pin if set, else the lowest selected id; null when nothing selected. */
  defaultId: number | null;
}

const INSTALLATIONS_URL = "https://api.github.com/app/installations";
const PER_PAGE = 100;
// Guard against a misbehaving server that never returns a short page.
const MAX_PAGES = 100;

// ─── Discovery ────────────────────────────────────────────────────────────────

interface RawInstallation {
  id: number;
  account?: { login?: string } | null;
  suspended_at?: string | null;
}

/**
 * Lists all installations of the App via GET /app/installations, following
 * pagination at 100 per page. Never throws — any failure is returned as an
 * error result so the caller can keep its last good list.
 */
export async function discoverInstallations(
  appJwt: string,
  fetchFn: FetchFn = fetch,
): Promise<DiscoveryResult> {
  const installations: DiscoveredInstallation[] = [];
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const resp = await fetchFn(
        `${INSTALLATIONS_URL}?per_page=${PER_PAGE}&page=${page}`,
        {
          headers: {
            Authorization: `Bearer ${appJwt}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
        },
      );
      if (!resp.ok) {
        return {
          ok: false,
          error: `GET /app/installations failed: ${resp.status} ${resp.statusText}`,
        };
      }
      const raw = (await resp.json()) as RawInstallation[];
      if (!Array.isArray(raw)) {
        return {
          ok: false,
          error: "GET /app/installations returned a non-array body",
        };
      }
      for (const r of raw) {
        installations.push({
          id: r.id,
          owner: r.account?.login ?? "",
          suspendedAt: r.suspended_at ?? null,
        });
      }
      if (raw.length < PER_PAGE) {
        return { ok: true, installations };
      }
    }
    return {
      ok: false,
      error: `GET /app/installations exceeded ${MAX_PAGES} pages`,
    };
  } catch (err) {
    return {
      ok: false,
      error: errorMessage(err),
    };
  }
}

// ─── Selection ────────────────────────────────────────────────────────────────

interface SelectInstallationsInput {
  discovered: DiscoveredInstallation[];
  /** Scoped repos as `org/repo` strings (agentReposRef.get()). */
  scopedRepos: string[];
  /** agentReposRef.hasSynced() — false means scope is unknown. */
  scopeSynced: boolean;
  /** The app's pinned installation id, if set. */
  pinnedId?: number | null;
}

/**
 * Pure selection. An installation is used only if its owner is in repo scope
 * (case-insensitive) or it is the pinned id. A pinned id wins over any other
 * discovered id for the same owner. Unsynced scope means pinned-only (never an
 * empty set when a pin exists).
 */
export function selectInstallations(
  input: SelectInstallationsInput,
): InstallationSelection {
  const { discovered, scopedRepos, scopeSynced } = input;
  const pinnedId = input.pinnedId ?? null;

  const scopedOwners = new Set(
    scopedRepos.map((r) => r.split("/")[0]?.toLowerCase()).filter(Boolean),
  );

  const byOwner = new Map<string, SelectedInstallation>();
  const pinnedFound = discovered.find((d) => d.id === pinnedId);

  for (const d of discovered) {
    const key = d.owner.toLowerCase();
    const isPinned = d.id === pinnedId;
    if (!isPinned && (!scopeSynced || !scopedOwners.has(key))) continue;

    const existing = byOwner.get(key);
    if (existing?.pinned) continue;
    if (!isPinned && existing && existing.id < d.id) continue;
    byOwner.set(key, {
      id: d.id,
      owner: d.owner,
      suspended: d.suspendedAt !== null,
      pinned: isPinned,
    });
  }

  const installations = [...byOwner.values()];
  if (pinnedId !== null && !pinnedFound) {
    installations.push({
      id: pinnedId,
      owner: null,
      suspended: false,
      pinned: true,
    });
  }
  installations.sort((a, b) => a.id - b.id);

  const defaultId =
    pinnedId !== null
      ? pinnedId
      : installations.length > 0
        ? installations[0].id
        : null;

  return { installations, defaultId };
}

// ─── Multi-app merge ──────────────────────────────────────────────────────────

/** One app's selection, the input to mergeInstallationsByOwner. */
interface AppInstallationSelection {
  /** null for a single unnamed app (its snapshot carries no appId). */
  appId: string | null;
  /** Lowest wins when two apps are installed on the same owner. */
  priority: number;
  pinnedId: number | null;
  installations: SelectedInstallation[];
}

interface MergedInstallation extends SelectedInstallation {
  appId: string | null;
  /** True when a higher-priority app owns this installation's owner. */
  shadowed: boolean;
}

/**
 * Pure merge of per-app selections by owner (case-insensitive). Apps are
 * ranked by priority, lowest first, input order breaking ties; the first app
 * to claim an owner wins it and every later app's installation for that owner
 * is shadowed. An installation with no known owner (a pin GitHub did not
 * return) never collides. Default: the pin, else the lowest winning id, of
 * the highest-priority app that won anything.
 */
export function mergeInstallationsByOwner(
  apps: readonly AppInstallationSelection[],
): { installations: MergedInstallation[]; defaultId: number | null } {
  const ranked = apps
    .map((app, index) => ({ app, index }))
    .sort((a, b) => a.app.priority - b.app.priority || a.index - b.index)
    .map(({ app }) => app);

  const claimed = new Set<string>();
  const installations: MergedInstallation[] = [];
  let defaultId: number | null = null;

  for (const app of ranked) {
    const won: number[] = [];
    for (const i of app.installations) {
      const key = i.owner?.toLowerCase() ?? null;
      const shadowed = key !== null && claimed.has(key);
      if (!shadowed) {
        if (key !== null) claimed.add(key);
        won.push(i.id);
      }
      installations.push({ ...i, appId: app.appId, shadowed });
    }
    if (defaultId === null && won.length > 0) {
      defaultId =
        app.pinnedId !== null && won.includes(app.pinnedId)
          ? app.pinnedId
          : Math.min(...won);
    }
  }

  installations.sort((a, b) => a.id - b.id);
  return { installations, defaultId };
}

// ─── Manager ──────────────────────────────────────────────────────────────────

type ManagerAuthFn = ConstructorParameters<
  typeof GitHubTokenManager
>[0]["auth"];

/** Status classes carried on mint-failed events — never an error message. */
type MintFailureClass = "4xx" | "5xx" | "network" | "other";

export type InstallationEvent =
  | { type: "discovered"; installationId: number; owner: string | null }
  | { type: "removed"; installationId: number }
  | { type: "minted"; installationId: number }
  | {
      type: "mint_failed";
      installationId: number;
      statusClass: MintFailureClass;
      status: number | null;
      broken: boolean;
      /**
       * Set (true) on the first repo-limit refusal after the installation
       * held a token: the published token must be dropped, not kept.
       */
      revoked?: boolean;
    }
  | { type: "discovery_failed" };

type InstallationHealth = "ok" | "broken" | "unknown";

export interface InstallationState {
  id: number;
  owner: string | null;
  pinned: boolean;
  health: InstallationHealth;
  /** Why the installation is broken; never contains token or key material. */
  reason: "suspended" | "mint_rejected" | null;
  /** The GitHub App id; set only for apps from the config bundle. */
  appId?: string;
  /**
   * Set (true) when a higher-priority app is installed on the same owner.
   * A shadowed installation is never minted and has no token file.
   */
  shadowed?: boolean;
}

/** One GitHub App the manager discovers installations for. */
export interface ManagedGitHubApp {
  /** null for a single unnamed app (the manager's `auth` option) — its state then carries no appId. */
  appId: string | null;
  /** Lowest wins when two apps are installed on the same owner. */
  priority: number;
  auth: ManagerAuthFn;
  pinnedId?: number | null;
}

export interface InstallationsSnapshot {
  installations: InstallationState[];
  defaultId: number | null;
}

interface GitHubInstallationsManagerOptions {
  /**
   * @octokit/auth-app auth function (App JWT via `type: "app"`) for the
   * single-app path. Ignored when `getApps` is set.
   */
  auth?: ManagerAuthFn;
  /**
   * The apps to discover installations for, read on every reconcile. When
   * set, replaces `auth`/`pinnedId`; installations are merged by owner,
   * lowest priority winning.
   */
  getApps?: () => ManagedGitHubApp[];
  fetchFn?: FetchFn;
  clock?: Clock;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  pinnedId?: number | null;
  refreshIntervalMs?: number;
  onEvent?: (event: InstallationEvent) => void;
  onChange?: (state: InstallationsSnapshot) => void;
  /**
   * Read on every mint. Non-null restricts each installation's token to the
   * repos listed for its owner (github-token-repo-limits.ts); an owner with no
   * listing, or too many repos, gets no token. Null/absent: unrestricted.
   */
  getRepoLimits?: () => RepoLimits | null;
}

// Shorter than GitHubTokenManager's REFRESH_BUFFER_MS so a tick always lands
// inside the pre-expiry window and re-mints before the token lapses.
const MANAGER_REFRESH_INTERVAL_MS = 4 * 60 * 1000;
const BROKEN_STATUSES = new Set([403, 404, 422]);

function failureClass(status: number | null): MintFailureClass {
  if (status === null) return "network";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return "other";
}

function statusOf(err: unknown): number | null {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : null;
}

interface Tracked {
  state: InstallationState;
  auth: ManagerAuthFn;
  tokens: GitHubTokenManager;
  lastToken: string | null;
  /** True while the repo limit refuses this installation's mint. */
  refused: boolean;
}

/**
 * Composes one GitHubTokenManager per selected installation behind a single
 * refresh timer. A broken installation (suspended, or mint rejected with
 * 403/404/422) never affects the others; transient mint errors (5xx, network)
 * are retried on the next tick. Nothing here throws out of the timer, and no
 * token or key is ever logged or placed on an event.
 */
export class GitHubInstallationsManager {
  private readonly opts: GitHubInstallationsManagerOptions;
  private readonly fetchFn: FetchFn;
  private readonly clock: Clock;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;
  private readonly tracked = new Map<number, Tracked>();
  private shadowed: InstallationState[] = [];
  /** Last successful discovery per app, used when that app's discovery fails. */
  private readonly lastDiscovered = new Map<string, DiscoveredInstallation[]>();
  private defaultId: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private rerun = false;
  private lastSnapshot = "";

  constructor(opts: GitHubInstallationsManagerOptions) {
    this.opts = opts;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.clock = opts.clock ?? SystemClock();
    this.setIntervalFn = opts.setIntervalFn ?? setInterval;
    this.clearIntervalFn = opts.clearIntervalFn ?? clearInterval;
  }

  getState(): InstallationsSnapshot {
    return {
      installations: [
        ...[...this.tracked.values()].map((t) => ({ ...t.state })),
        ...this.shadowed.map((s) => ({ ...s })),
      ].sort((a, b) => a.id - b.id),
      defaultId: this.defaultId,
    };
  }

  /** The repo limit for an installation's owner, or undefined when unrestricted. */
  private repositoryNamesFor(installationId: number): string[] | undefined {
    const limits = this.opts.getRepoLimits?.() ?? null;
    if (limits === null) return undefined;
    const owner = this.tracked.get(installationId)?.state.owner ?? null;
    try {
      return repositoryNamesFor(limits, owner);
    } catch (err) {
      if (err instanceof RepoLimitError) {
        // Expected state (no repos listed / too many), not a fault.
        console.log(`[github-installations] ${err.message}`);
      }
      throw err;
    }
  }

  /** Returns a fresh installation token; throws if the installation is unknown or broken. */
  async getToken(installationId: number): Promise<string> {
    const t = this.tracked.get(installationId);
    if (!t) throw new Error(`unknown installation ${installationId}`);
    if (t.state.health === "broken") {
      throw new Error(`installation ${installationId} is broken`);
    }
    return t.tokens.getToken();
  }

  /** Starts the single refresh timer. Idempotent. */
  start(): void {
    if (this.timer !== null) return;
    this.timer = this.setIntervalFn(() => {
      void this.refresh();
    }, this.opts.refreshIntervalMs ?? MANAGER_REFRESH_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer !== null) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
  }

  /**
   * Re-runs discovery and selection. `scopeOwners` is the set of repo owners
   * the agent is scoped to, or null while scope is not yet synced. On a
   * discovery failure the previous installation list is kept untouched.
   */
  async reconcile(scopeOwners: string[] | null): Promise<void> {
    try {
      const perApp: AppInstallationSelection[] = [];
      const authById = new Map<number, ManagerAuthFn>();
      const suspendedById = new Map<number, boolean>();
      const apps = this.apps();
      let anyDiscovered = false;
      for (const app of apps) {
        const key = app.appId ?? "";
        let discovered = await this.discover(app);
        if (discovered) {
          this.lastDiscovered.set(key, discovered);
          anyDiscovered = true;
        } else {
          this.emit({ type: "discovery_failed" });
          discovered = this.lastDiscovered.get(key) ?? null;
        }
        if (!discovered) continue;
        for (const d of discovered) {
          suspendedById.set(d.id, d.suspendedAt !== null);
        }
        const pinnedId = app.pinnedId ?? null;
        const selection = selectInstallations({
          discovered,
          scopedRepos: (scopeOwners ?? []).map((o) => `${o}/-`),
          scopeSynced: scopeOwners !== null,
          pinnedId,
        });
        for (const i of selection.installations) {
          if (!authById.has(i.id)) authById.set(i.id, app.auth);
        }
        perApp.push({
          appId: app.appId,
          priority: app.priority,
          pinnedId,
          installations: selection.installations,
        });
      }
      // Every app failed: keep the previous installation list untouched.
      if (!anyDiscovered) return;
      const appKeys = new Set(apps.map((a) => a.appId ?? ""));
      for (const key of [...this.lastDiscovered.keys()]) {
        if (!appKeys.has(key)) this.lastDiscovered.delete(key);
      }

      const merged = mergeInstallationsByOwner(perApp);
      const winners = merged.installations.filter((i) => !i.shadowed);
      const selectedIds = new Set(winners.map((i) => i.id));

      for (const id of [...this.tracked.keys()]) {
        if (!selectedIds.has(id)) {
          this.tracked.delete(id);
          this.emit({ type: "removed", installationId: id });
        }
      }
      this.shadowed = merged.installations
        .filter((i) => i.shadowed)
        .map((sel) => {
          const suspended = sel.suspended || suspendedById.get(sel.id) === true;
          return {
            id: sel.id,
            owner: sel.owner,
            pinned: sel.pinned,
            health: suspended ? "broken" : "unknown",
            reason: suspended ? "suspended" : null,
            ...(sel.appId !== null ? { appId: sel.appId } : {}),
            shadowed: true,
          };
        });
      for (const sel of winners) {
        const suspended = sel.suspended || suspendedById.get(sel.id) === true;
        const existing = this.tracked.get(sel.id);
        const state: InstallationState = {
          id: sel.id,
          owner: sel.owner,
          pinned: sel.pinned,
          // A mint rejection or lifted suspension is retried after a reconcile.
          health: suspended ? "broken" : (existing?.state.health ?? "unknown"),
          reason: suspended ? "suspended" : (existing?.state.reason ?? null),
          ...(sel.appId !== null ? { appId: sel.appId } : {}),
        };
        if (
          !suspended &&
          (state.reason === "mint_rejected" || state.reason === "suspended")
        ) {
          state.health = "unknown";
          state.reason = null;
        }
        const auth = authById.get(sel.id) as ManagerAuthFn;
        if (existing && existing.auth === auth) {
          existing.state = state;
        } else {
          // New installation, or its app's credentials changed: a fresh
          // token manager so nothing minted with the old key is reused.
          this.tracked.set(sel.id, {
            state,
            auth,
            lastToken: null,
            refused: false,
            tokens: new GitHubTokenManager({
              auth,
              installationId: sel.id,
              clock: this.clock,
              getRepositoryNames: () => this.repositoryNamesFor(sel.id),
            }),
          });
          if (!existing) {
            this.emit({
              type: "discovered",
              installationId: sel.id,
              owner: sel.owner,
            });
          }
        }
      }
      this.defaultId = merged.defaultId;
      this.notifyIfChanged();
    } catch (err) {
      console.error(
        "[github-installations] reconcile failed:",
        err instanceof Error ? err.name : "error",
      );
      this.emit({ type: "discovery_failed" });
    }
  }

  /** The configured apps, or the single `auth`/`pinnedId` app. */
  private apps(): ManagedGitHubApp[] {
    if (this.opts.getApps) return this.opts.getApps();
    if (!this.opts.auth) return [];
    return [
      {
        appId: null,
        priority: 0,
        auth: this.opts.auth,
        pinnedId: this.opts.pinnedId,
      },
    ];
  }

  /** One app's installations, or null on any failure (never throws). */
  private async discover(
    app: ManagedGitHubApp,
  ): Promise<DiscoveredInstallation[] | null> {
    try {
      const jwt = (await app.auth({ type: "app" })).token;
      const result = await discoverInstallations(jwt, this.fetchFn);
      return result.ok ? result.installations : null;
    } catch (err) {
      console.error(
        "[github-installations] reconcile failed:",
        err instanceof Error ? err.name : "error",
      );
      return null;
    }
  }

  /**
   * One timer tick: mint/refresh every non-broken installation independently.
   * A call made while a pass is in flight (e.g. a config-sync tick landing
   * during a timer tick) is not dropped: it waits for that pass, then runs
   * one more so it sees the latest repo limits.
   */
  refresh(): Promise<void> {
    if (this.inFlight) {
      this.rerun = true;
      return this.inFlight;
    }
    const run = (async () => {
      do {
        this.rerun = false;
        await this.refreshOnce();
      } while (this.rerun);
    })().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async refreshOnce(): Promise<void> {
    try {
      await Promise.all(
        [...this.tracked.values()]
          .filter((t) => t.state.health !== "broken")
          .map((t) => this.mintOne(t)),
      );
      this.notifyIfChanged();
    } catch (err) {
      console.error(
        "[github-installations] refresh failed:",
        err instanceof Error ? err.name : "error",
      );
    }
  }

  private async mintOne(t: Tracked): Promise<void> {
    const id = t.state.id;
    try {
      const token = await t.tokens.getToken();
      t.state.health = "ok";
      t.refused = false;
      if (token !== t.lastToken) {
        t.lastToken = token;
        this.emit({ type: "minted", installationId: id });
      }
    } catch (err) {
      // A repo-limit refusal (list narrowed or emptied) revokes the token
      // already published, once per refusal spell, so writers drop it now
      // instead of serving it until it expires.
      const refused = err instanceof RepoLimitError;
      const revoked = refused && !t.refused;
      if (refused) {
        t.refused = true;
        t.lastToken = null;
      }
      const status = statusOf(err);
      const broken = status !== null && BROKEN_STATUSES.has(status);
      if (broken) {
        t.state.health = "broken";
        t.state.reason = "mint_rejected";
        t.lastToken = null;
      }
      this.emit({
        type: "mint_failed",
        installationId: id,
        statusClass: failureClass(status),
        status,
        broken,
        ...(revoked ? { revoked: true } : {}),
      });
    }
  }

  private emit(event: InstallationEvent): void {
    console.log(`[github-installations] ${JSON.stringify(event)}`);
    try {
      this.opts.onEvent?.(event);
    } catch {
      // a faulty listener must never break the refresh loop
    }
  }

  private notifyIfChanged(): void {
    const snapshot = this.getState();
    const key = JSON.stringify(snapshot);
    if (key === this.lastSnapshot) return;
    this.lastSnapshot = key;
    try {
      this.opts.onChange?.(snapshot);
    } catch {
      // a faulty listener must never break the refresh loop
    }
  }
}
