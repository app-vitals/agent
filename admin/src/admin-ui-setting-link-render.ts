// Leaf module for the cross-link markup, imported by the card renderers; kept
// apart from admin-ui-agent-setting-links.ts, which imports those pages.

import { escapeHtml } from "./admin-ui-styles.ts";

export interface AgentSettingLink {
  text: string;
  href: string;
}

/** The card a link set belongs to. */
export type AgentSettingLinkKey =
  | "slack"
  | "envTemplate"
  | "githubEnterprise"
  | "services"
  | "image"
  | "template";

/** The links as one paragraph tagged with the card key; "" when none. */
export function renderSettingLinks(
  key: AgentSettingLinkKey,
  links: readonly AgentSettingLink[] | undefined,
): string {
  if (!links || links.length === 0) return "";
  const anchors = links
    .map((l) => `<a href="${escapeHtml(l.href)}">${escapeHtml(l.text)}</a>`)
    .join(" · ");
  return `<p class="help-text" data-setting-link="${key}">${anchors}</p>`;
}
