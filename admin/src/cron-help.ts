/**
 * admin/src/cron-help.ts
 *
 * Per-cron help for the agent detail page's Cron Jobs card. A specialty's
 * default crons (specialty-defaults.ts) may each carry a short summary and a
 * docs link; the card shows them in the shared info tooltip next to the cron's
 * name. The wording belongs to whoever supplies the defaults, never to the
 * platform: a cron with no help entry renders exactly as before.
 */

import { ADMIN_DOCS_BASE_URL } from "./admin-ui-info-tip.ts";
import type { SpecialtyDefaults } from "./specialty-defaults.ts";

/** Help shown for one cron: one or two sentences plus a docs link. */
export interface CronHelp {
  /** Plain-text summary shown in the tooltip. */
  summary: string;
  /** Absolute docs URL; must start with ADMIN_DOCS_BASE_URL. */
  docsHref: string;
}

/** Longest summary a tooltip shows; the same limit the help catalogue uses. */
export const CRON_HELP_MAX_SUMMARY_LENGTH: number = 280;

/** Resolves a cron's name to its help, or undefined when there is none. */
export type CronHelpLookup = (cronName: string) => CronHelp | undefined;

/** True when the help is safe to show: a real summary and a docs-site link. */
export function isValidCronHelp(help: unknown): help is CronHelp {
  if (typeof help !== "object" || help === null) return false;
  const { summary, docsHref } = help as Record<string, unknown>;
  if (typeof summary !== "string" || typeof docsHref !== "string") return false;
  const trimmed = summary.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= CRON_HELP_MAX_SUMMARY_LENGTH &&
    docsHref.startsWith(ADMIN_DOCS_BASE_URL)
  );
}

/**
 * Builds the lookup for one specialty's defaults. Invalid entries (empty or
 * over-long summary, a link outside the docs site) are dropped so a bad entry
 * hides its tooltip instead of rendering a broken one. Names are matched
 * exactly; a Map keeps prototype keys such as "constructor" from resolving.
 */
export function buildCronHelpLookup(
  defaults: SpecialtyDefaults | undefined,
): CronHelpLookup {
  const byName = new Map<string, CronHelp>();
  for (const cron of defaults?.crons ?? []) {
    if (isValidCronHelp(cron.help)) {
      byName.set(cron.name, {
        summary: cron.help.summary.trim(),
        docsHref: cron.help.docsHref,
      });
    }
  }
  return (cronName) => byName.get(cronName);
}
