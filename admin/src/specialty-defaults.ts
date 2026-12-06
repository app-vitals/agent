/**
 * admin/src/specialty-defaults.ts
 *
 * The shape of a specialty's default crons, tools and plugins as supplied by
 * an AdminExtension's specialtyDefaults() hook (admin-extension.ts). The cron
 * reconcile (agent-cron-jobs.ts) and create-time seeding (agents.ts) consult
 * the hook first and fall back to the built-in type (lib/specialist-type.ts)
 * when it returns nothing. Kept in its own module so those services can name the types without
 * importing admin-extension.ts.
 */

export interface SpecialtyDefaultCronHelp {
  summary: string;
  docsHref: string;
}

/** A default cron template; defaults optional. */
export interface SpecialtyDefaultCron {
  name: string;
  schedule: string;
  prompt: string;
  preCheck?: string;
  silent?: boolean;
  /** Initial enabled state for a newly created row; defaults to true. */
  enabled?: boolean;
  /** Name of another cron in this same list. */
  parentCron?: string;
  /**
   * Shown in the info tooltip beside this cron on the agent detail page
   * (cron-help.ts). Display only: never stored on the cron row.
   */
  help?: SpecialtyDefaultCronHelp;
}

/** Any field left undefined falls back to the built-in type for that field. */
export interface SpecialtyDefaults {
  crons?: readonly SpecialtyDefaultCron[];
  tools?: readonly string[];
  plugins?: readonly string[];
}

/** Resolves a specialty name to extension-supplied defaults, if any. */
export type SpecialtyDefaultsResolver = (
  specialty: string,
) => SpecialtyDefaults | undefined;
