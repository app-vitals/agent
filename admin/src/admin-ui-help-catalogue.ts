/**
 * admin/src/admin-ui-help-catalogue.ts
 *
 * Typed catalogue of help-tooltip content for the admin UI, keyed by help id.
 * Each entry has a plain-text summary and a glossary anchor; the docs link is
 * ADMIN_DOCS_BASE_URL + "admin-console-glossary#" + anchor.
 */

import { ADMIN_DOCS_BASE_URL, renderInfoTip } from "./admin-ui-info-tip.ts";

export interface HelpEntry {
  /** Plain-text summary (<= 280 chars). */
  summary: string;
  /** Section anchor in the admin console glossary. */
  anchor: string;
}

export const HELP_CATALOGUE = {
  specialty: {
    summary:
      "What the agent is meant to be good at. The specialty is added to the agent's instructions.",
    anchor: "specialty",
  },
  runtime: {
    summary:
      "Where the agent's code runs: on the platform cluster or on a machine you manage. This decides how the agent is started, updated and stopped.",
    anchor: "runtime",
  },
  "review-author-allowlist": {
    summary:
      "GitHub usernames whose pull requests the agent reviews automatically. Pull requests from anyone else are skipped.",
    anchor: "review-author-allowlist",
  },
  "patch-author-allowlist": {
    summary:
      "GitHub usernames whose pull requests the agent may push fixes to. Pull requests from anyone else are never patched.",
    anchor: "patch-author-allowlist",
  },
  "github-pat-vs-app": {
    summary:
      "A personal access token acts as one person. A GitHub App has its own identity, scoped to the repositories it is installed on.",
    anchor: "github-pat-vs-app",
  },
  "github-app-id": {
    summary:
      "The numeric ID GitHub assigns to an App. Find it on the App's settings page under About.",
    anchor: "github-app-id",
  },
  "github-installation-id": {
    summary:
      "The numeric ID of one installation of the App on an organization or account. It appears in the installation settings URL.",
    anchor: "github-installation-id",
  },
  "account-status": {
    summary:
      "Whether the account is active, suspended, or its trial has expired. Suspended and trial-expired accounts have their agents' crons disabled.",
    anchor: "account-status",
  },
  "account-trial-expires": {
    summary:
      "The date when an account's trial ends. After this date the status becomes trial_expired and the account's agent crons are disabled until the trial is extended or cleared and the account is reactivated.",
    anchor: "account-trial-expires",
  },
  "deployment-wide-fallback": {
    summary:
      "This value is not set for the account, so the deployment's default is used instead. Set a value on the account to override the default.",
    anchor: "deployment-wide-fallback",
  },
  "badge-from-helm-values": {
    summary:
      "The value comes from the deployment's Helm chart values, not from the console. Edits made here are overwritten on the next admin restart.",
    anchor: "badge-from-helm-values",
  },
  "badge-user-can-push": {
    summary:
      "Your GitHub account has write access to this repository, so changes you push will be accepted.",
    anchor: "badge-user-can-push",
  },
  "badge-user-cannot-push": {
    summary:
      "Your GitHub account lacks write access to this repository, so you cannot push changes to it.",
    anchor: "badge-user-cannot-push",
  },
} as const satisfies Record<string, HelpEntry>;

export type HelpId = keyof typeof HELP_CATALOGUE;

/** Look up a catalogue entry; undefined for unknown ids and prototype keys. */
export function getHelpEntry(id: string): HelpEntry | undefined {
  if (!Object.hasOwn(HELP_CATALOGUE, id)) return undefined;
  return HELP_CATALOGUE[id as HelpId];
}

/** Absolute docs URL for a catalogue entry. */
export function helpDocsHref(entry: HelpEntry): string {
  return `${ADMIN_DOCS_BASE_URL}admin-console-glossary#${entry.anchor}`;
}

/**
 * Render the info tooltip for a catalogue id (popover id `help-${id}`).
 * Returns "" for an unknown id so a stale reference never breaks a page.
 */
export function renderHelpTip(
  id: string,
  label: string,
  align?: "start" | "end",
): string {
  const entry = getHelpEntry(id);
  if (!entry) return "";
  return renderInfoTip({
    id: `help-${id}`,
    label,
    summary: entry.summary,
    docsHref: helpDocsHref(entry),
    align,
  });
}
