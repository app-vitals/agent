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

/**
 * Keeps ids and anchors as literal types but widens `summary` to `string`, so
 * the emitted declaration carries no summary text and a copy edit is not seen
 * as a public API change by the breaking-change gate.
 */
function defineHelp<const T extends Record<string, HelpEntry>>(
  catalogue: T,
): { [K in keyof T]: { summary: string; anchor: T[K]["anchor"] } } {
  return catalogue;
}

export const HELP_CATALOGUE = defineHelp({
  specialty: {
    summary:
      "What the agent is meant to be good at. The specialty is added to the agent's instructions.",
    anchor: "specialty",
  },
  "restrict-slack-to-members": {
    summary:
      "Off by default: anyone in the connected Slack workspace who can message or mention the bot can drive this agent. Turn on to limit it to the agent's members. With no members, turning it on blocks every Slack sender.",
    anchor: "restrict-slack-to-members",
  },
  runtime: {
    summary:
      "Where the agent's code runs: on the platform cluster or on a machine you manage. This decides how the agent is started, updated and stopped.",
    anchor: "runtime",
  },
  "review-author-allowlist": {
    summary:
      "GitHub usernames whose pull requests the agent reviews automatically. An empty list means every author is reviewed. Once it has entries, other authors are skipped unless someone requests this agent as reviewer (Review on request).",
    anchor: "review-author-allowlist",
  },
  "patch-author-allowlist": {
    summary:
      "GitHub usernames whose pull requests the agent may also push fixes to, on top of its own pull requests. An empty list means the agent patches only its own pull requests.",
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
  "audit-event-outcome": {
    summary:
      "Whether the audited action succeeded, was denied by an access check, or failed with an error.",
    anchor: "audit-event-outcome",
  },
  "badge-from-helm-values": {
    summary:
      "The value comes from the deployment's Helm chart values, not from the console. Edits made here are overwritten on the next admin restart.",
    anchor: "badge-from-helm-values",
  },
  "badge-user-can-push": {
    summary: "The GitHub user bound to this agent can push to this repository.",
    anchor: "badge-user-can-push",
  },
  "badge-user-cannot-push": {
    summary:
      "The GitHub user bound to this agent cannot push to this repository.",
    anchor: "badge-user-cannot-push",
  },
  "cron-system-vs-custom": {
    summary:
      "System crons are created and kept in sync by the platform; they cannot be edited or deleted here. Custom crons are yours to add, edit and remove.",
    anchor: "cron-system-vs-custom",
  },
  "cron-schedule": {
    summary:
      "When the cron fires, as a five-field cron expression: minute, hour, day of month, month, day of week. Example: 0 * * * * runs every hour.",
    anchor: "cron-schedule",
  },
  "cron-precheck": {
    summary:
      "An optional script that runs before the prompt. Its output becomes the prompt; if it has nothing to report, the run is skipped.",
    anchor: "cron-precheck",
  },
  "cron-target": {
    summary:
      "The Slack channel the cron posts its result to. Empty means the cron does not post to a channel.",
    anchor: "cron-target",
  },
  "template-following-detached": {
    summary:
      "Following: template changes reach this agent. Detached: they no longer do, and your own rows are kept. Reattaching reconciles the agent against the template.",
    anchor: "template-following-detached",
  },
  "template-row-source": {
    summary:
      "default: from the agent type or the platform. template: from the agent template. agent: set on this agent, overrides the template. disabled: removed here and not re-added by the template. from image: baked into the agent image; only an image update changes it.",
    anchor: "template-row-source",
  },
  "agent-policy": {
    summary:
      "Per-agent rules for how reviews are posted, whether the agent may review its own PRs, and how long work is kept. Review on request lets anyone with write access trigger a review, bypassing the review allowlist. Retention 0 keeps review files forever.",
    anchor: "agent-policy",
  },
  "task-store-tokens": {
    summary:
      "Bearer tokens the agent uses to call the task store. The kind sets what the token may do. A token is shown once when created.",
    anchor: "task-store-tokens",
  },
  "owner-identities": {
    summary:
      "Read-only trace from this agent to its owner and to the identities it uses with Anthropic and GitHub. Blank means not set up.",
    anchor: "owner-identities",
  },
  "tools-pattern": {
    summary:
      "A permission rule for a tool the agent may run, such as Bash(git:*); the brackets narrow it. Unscoped Bash and the web tools (WebSearch, WebFetch) are powerful, and so is Monitor: in sensitive setups scope them (agent templates can override the tool list).",
    anchor: "tools-pattern",
  },
  plugins: {
    summary:
      "Plugins add commands, skills and agents. Write plugin@marketplace; a bare name is read from the shipwright marketplace.",
    anchor: "plugins",
  },
  "marketplace-ref": {
    summary:
      "The tag or commit of the marketplace to install from. Pin a tag or commit sha: a branch, or a blank ref (the default branch), follows the branch tip, so changes reach the agent without review.",
    anchor: "marketplace-ref",
  },
  "marketplace-origin": {
    summary:
      "remote: added to this agent and editable here. from image: baked into the agent image; only an image update changes it. disabled: removed from this agent and not re-added by the template.",
    anchor: "marketplace-origin",
  },
  "sync-manifest": {
    summary:
      "A manifest describing which GitHub installations and repositories to sync for this agent. Paste a token to run the sync.",
    anchor: "sync-manifest",
  },
  "repo-user-push": {
    summary:
      "user can push / user cannot push: whether the GitHub user bound to this agent can push to the repo.",
    anchor: "repo-user-push",
  },
  "repo-uncovered": {
    summary:
      "not on installation: the agent's GitHub App installation does not cover this repo. Nothing is changed automatically.",
    anchor: "repo-uncovered",
  },
  "allowed-services": {
    summary:
      "Service images agents may run beside them. Each entry records the tag you approved and the digest it resolved to; services always run that digest, even if the tag moves later.",
    anchor: "allowed-services",
  },
  "agent-services": {
    summary:
      "A compose-style block of services (such as a database) started with the agent. Every image must be on the account's allowed services; saved images are pinned to the approved digest.",
    anchor: "agent-services",
  },
  "template-managed-by": {
    summary:
      "from Helm values: an item with this badge is set by admin.templateSeed in the Helm values, and edits to it are overwritten on the next admin restart. Items without the badge are not affected.",
    anchor: "template-managed-by",
  },
  "image-registries": {
    summary:
      "Container registries an account pulls agent images from. The pull credential is write-only: it is stored encrypted and never shown again.",
    anchor: "image-registries",
  },
  "account-images": {
    summary:
      "Images registered by reference. The tag you enter is resolved to a digest, and agents run that digest. Re-resolve to pick up a moved tag. Images whose platform base version is behind the latest release are flagged.",
    anchor: "account-images",
  },
  "agent-image": {
    summary:
      "The registered image this agent runs, pinned by digest. Platform default runs the deployment's standard agent image.",
    anchor: "agent-image",
  },
});

/**
 * One plain sentence shown inline under a control, checked against the code
 * that reads the setting (see the PR description for the locations). Keyed by
 * catalogue id, or `policy-<field>` for the Agent Policy fields. The tooltip
 * summaries above stay; these are the always-visible short form.
 */
export type InlineHelpId =
  | "restrict-slack-to-members"
  | "review-author-allowlist"
  | "patch-author-allowlist"
  | "agent-services"
  | "policy-auto-post-reviews"
  | "policy-allow-self-review"
  | "policy-cleanup-merged-worktrees"
  | "policy-review-on-request"
  | "policy-min-confidence"
  | "policy-max-findings"
  | "policy-cleanup-after-days"
  | "policy-review-retention-days"
  | "policy-signed-commits";

export const INLINE_HELP: Record<InlineHelpId, string> = {
  "restrict-slack-to-members":
    "When on, only this agent's members may message it over Slack; with no members, every Slack sender is blocked.",
  "review-author-allowlist":
    "The agent reviews pull requests from these authors; an empty list means every author is reviewed.",
  "patch-author-allowlist":
    "The agent may also push fixes to pull requests from these authors; an empty list means only its own pull requests.",
  "agent-services":
    "Sidecar services (such as a database) started with the agent; every image must be on the account's allowed services and is pinned to the approved digest. Leave empty to clear.",
  "policy-auto-post-reviews":
    "Off stages reviews for owner approval and notifies Slack instead of posting them to GitHub.",
  "policy-allow-self-review":
    "Whether the agent reviews its own open pull requests; a reviewer request naming the agent overrides this when Review on request is on.",
  "policy-cleanup-merged-worktrees":
    "Removes worktrees of merged or closed pull requests once they have been unchanged for 24 hours.",
  "policy-review-on-request":
    "When on, anyone with write access can trigger a review by requesting this agent as reviewer, even for authors outside the review allowlist or the agent's own pull requests.",
  "policy-min-confidence":
    "Minimum finding confidence (0 to 100) for a finding to appear in a review.",
  "policy-max-findings": "Maximum number of findings included in one review.",
  "policy-cleanup-after-days":
    "Age in days after which the stale-worktree sweep removes a worktree.",
  "policy-review-retention-days":
    "Delete review files older than this many days (0 to 3650); 0 keeps them forever. Review files for pull requests awaiting a human post are never deleted.",
  "policy-signed-commits":
    "Commits are made through the GitHub API so they show Verified; executable bits and symlinks need the per-call bypass.",
};

/** Render the always-visible sentence for an inline help id. */
export function renderInlineHelp(id: InlineHelpId, style = ""): string {
  return `<p class="help-text" data-inline-help="${id}"${style ? ` style="${style}"` : ""}>${INLINE_HELP[id]}</p>`;
}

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
