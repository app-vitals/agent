/**
 * admin/src/page-help.ts
 *
 * Page-level help for the platform's own pages. An AdminExtension may supply
 * one short summary and a docs link per page slot (its pageHelp() hook); the
 * page then shows them in the shared info tooltip beside its title. The wording
 * belongs to whoever supplies it, never to the platform: with no extension, or
 * no entry for a slot, the page renders exactly as before.
 */

import { renderInfoTip } from "./admin-ui-info-tip.ts";
import { isValidCronHelp } from "./cron-help.ts";

/** The platform pages that can show page-level help. */
// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const PAGE_HELP_SLOTS = [
  "agent-detail",
  "new-agent",
  "settings",
] as const;

export type PageHelpSlot = (typeof PAGE_HELP_SLOTS)[number];

/** Help shown for one page: one or two sentences plus a docs link. */
export interface PageHelp {
  /** Plain-text summary shown in the tooltip (at most 280 characters). */
  summary: string;
  /** Absolute docs URL; must start with ADMIN_DOCS_BASE_URL. */
  docsHref: string;
}

/** Resolves a page slot to its help, or undefined when there is none. */
export type PageHelpLookup = (slot: PageHelpSlot) => PageHelp | undefined;

/** Anything with the optional pageHelp() hook; AdminExtension satisfies it. */
export interface PageHelpSource {
  pageHelp?(slot: PageHelpSlot): PageHelp | undefined;
}

/**
 * Builds the lookup over every source's pageHelp() hook, resolved once. The
 * first source with a valid entry for a slot wins. An invalid entry (empty or
 * over-long summary, a link outside the docs site) and a throwing hook are
 * skipped, so a bad entry hides its tooltip instead of breaking the page.
 */
export function collectPageHelp(
  sources: readonly PageHelpSource[],
): PageHelpLookup {
  const bySlot = new Map<PageHelpSlot, PageHelp>();
  for (const slot of PAGE_HELP_SLOTS) {
    for (const source of sources) {
      let help: unknown;
      try {
        help = source.pageHelp?.(slot);
      } catch {
        help = undefined;
      }
      if (isValidCronHelp(help)) {
        bySlot.set(slot, {
          summary: help.summary.trim(),
          docsHref: help.docsHref,
        });
        break;
      }
    }
  }
  return (slot) => bySlot.get(slot);
}

/**
 * The info tooltip for a page slot (popover id `page-help-${slot}`), or ""
 * when there is no help for it.
 */
export function renderPageHelpTip(
  help: PageHelp | undefined,
  slot: PageHelpSlot,
  label: string,
  align?: "start" | "end",
): string {
  if (!help) return "";
  return renderInfoTip({
    id: `page-help-${slot}`,
    label,
    summary: help.summary,
    docsHref: help.docsHref,
    align,
  });
}
