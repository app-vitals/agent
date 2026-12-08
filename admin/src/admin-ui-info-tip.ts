/**
 * admin/src/admin-ui-info-tip.ts
 *
 * Shared CSS-only info tooltip: a focusable ⓘ button plus a popover that opens
 * on hover and keyboard focus. Styles live in baseStyles() (admin-ui-styles.ts).
 */

import { escapeHtml } from "@app-vitals/agent-lib/web/toolbar.ts";

/** Base URL for product docs links shown in info tooltips. */
export const ADMIN_DOCS_BASE_URL: string =
  "https://shipwrightharness.com/docs/";

export interface InfoTipOptions {
  /** Unique id; becomes the popover element id (aria-describedby target). */
  id: string;
  /** Short subject name, used in the button's aria-label ("About {label}"). */
  label: string;
  /** Plain-text summary shown in the popover (escaped). */
  summary: string;
  /** Absolute URL for the "Learn more →" link. */
  docsHref: string;
  /** "end" opens the popover leftward (anchored to the right edge). */
  align?: "start" | "end";
}

/** Focusable info button + CSS popover with a docs link. */
export function renderInfoTip(opts: InfoTipOptions): string {
  const id = escapeHtml(opts.id);
  const alignClass = opts.align === "end" ? " info-tip-end" : "";
  return `<span class="info-tip${alignClass}"><button type="button" class="info-tip-btn" onclick="event.preventDefault();event.stopPropagation()" aria-label="About ${escapeHtml(opts.label)}" aria-describedby="${id}">ⓘ</button><span role="tooltip" id="${id}" class="info-tip-pop">${escapeHtml(opts.summary)}<a href="${escapeHtml(opts.docsHref)}" target="_blank" rel="noopener">Learn more →</a></span></span>`;
}
