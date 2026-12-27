/**
 * runtime/github-pat.ts
 *
 * The agent's GitHub PAT, from one place. The runtime credential record's
 * GH_TOKEN comes first; without one, the PAT is the GH_TOKEN the env holds
 * (the env bundle's copy, or one set by the deployment itself).
 *
 * A record PAT is kept out of process.env, so no child the runtime spawns
 * inherits it. Every reader (the broker publisher, the runtime's own gh calls,
 * the repo access probe) asks this holder instead of reading GH_TOKEN. Only
 * while the agent is known to have no brokered gh or git route does the record
 * PAT go into process.env, as a bundle PAT always has: that agent's gh and git
 * have no other way to authenticate.
 *
 * While the record supplies the PAT, the env's own GH_TOKEN (a bundle copy or
 * the deployment's value) is taken out of process.env and kept aside; it is
 * put back before each env apply, so the apply sees process.env as the bundle
 * and deployment left it, and it is the PAT again once the record has none.
 *
 * Nothing here logs.
 */

/** The record and env name of the agent's PAT. */
export const GITHUB_PAT_NAME: string = "GH_TOKEN";

/**
 * What the runtime last learned about the agent's brokered gh and git routes.
 * `unknown` until the first answer; a failed lookup keeps the last answer.
 */
export type GitHubRouteState = "unknown" | "routed" | "unrouted";

export interface GitHubPatHolderOptions {
  /** The env the PAT is applied to. Defaults to `process.env`. */
  processEnv?: Record<string, string | undefined>;
}

export class GitHubPatHolder {
  private readonly env: Record<string, string | undefined>;
  /** The record's PAT, set by the last applyEnv. */
  private recordPat: string | undefined;
  /** The env's own GH_TOKEN, kept aside while the record supplies the PAT. */
  private aside: string | undefined;
  private routes: GitHubRouteState = "unknown";

  constructor(options: GitHubPatHolderOptions = {}) {
    this.env = options.processEnv ?? process.env;
  }

  /**
   * Runs one env apply (`apply`) and then takes the PAT out of the env when
   * `record` supplies it. Synchronous, so no child is spawned in between.
   * Returns what `apply` returns.
   */
  applyEnv<T>(record: Readonly<Record<string, string>>, apply: () => T): T {
    if (this.recordPat !== undefined) {
      if (this.aside === undefined) delete this.env[GITHUB_PAT_NAME];
      else this.env[GITHUB_PAT_NAME] = this.aside;
      this.aside = undefined;
    }
    const result = apply();
    this.recordPat = record[GITHUB_PAT_NAME] || undefined;
    if (this.recordPat !== undefined) {
      this.aside = this.env[GITHUB_PAT_NAME];
      this.placeRecordPat();
    }
    return result;
  }

  /** Records the broker's answer about the agent's gh and git routes. */
  setRouteState(state: GitHubRouteState): void {
    this.routes = state;
    if (this.recordPat !== undefined) this.placeRecordPat();
  }

  routeState(): GitHubRouteState {
    return this.routes;
  }

  /** The agent's PAT: the record's, else the env's GH_TOKEN. */
  pat(): string | undefined {
    return this.recordPat ?? (this.env[GITHUB_PAT_NAME] || undefined);
  }

  /** True while the PAT comes from the runtime credential record. */
  fromRecord(): boolean {
    return this.recordPat !== undefined;
  }

  private placeRecordPat(): void {
    if (this.routes === "unrouted") this.env[GITHUB_PAT_NAME] = this.recordPat;
    else delete this.env[GITHUB_PAT_NAME];
  }
}
