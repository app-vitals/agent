/**
 * admin/src/github-apps-capabilities.ts
 * Table of GitHub capabilities and the App each one needs, plus a resolver
 * that turns a GithubAppsState into per-capability availability.
 */

import {
  type GithubAppsState,
  LOOKUP_MISSING_REASON,
  LOOKUP_ONLY_REASON,
} from "./github-apps-state";

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const GITHUB_CAPABILITY_IDS = {
  appsList: "apps-list",
  appCreateManifest: "app-create-manifest",
  appAddExisting: "app-add-existing",
  appEditRemove: "app-edit-remove",
  addAnotherOrgLink: "add-another-org-link",
  connectButtons: "connect-buttons",
  appInstallations: "app-installations",
  repoCrawlCache: "repo-crawl-cache",
  systemCronsRepoPicker: "system-crons-repo-picker",
  usernameAccessPreview: "username-access-preview",
  repoRemovalCheck: "repo-removal-check",
  installationReposList: "installation-repos-list",
  sync: "sync",
  installOnOrg: "install-on-org",
  uninstallFromOrg: "uninstall-from-org",
} as const;

export type GithubCapabilityId =
  (typeof GITHUB_CAPABILITY_IDS)[keyof typeof GITHUB_CAPABILITY_IDS];

export type GithubCapabilityRequirement =
  | "always"
  | "lookup"
  | "lookup+installer";

export interface GithubCapability {
  id: GithubCapabilityId;
  label: string;
  requirement: GithubCapabilityRequirement;
}

export interface GithubCapabilityAvailable extends GithubCapability {
  status: "available";
}

export interface GithubCapabilityDisabled extends GithubCapability {
  status: "disabled";
  reason: string;
}

export type ResolvedGithubCapability =
  | GithubCapabilityAvailable
  | GithubCapabilityDisabled;

const ID = GITHUB_CAPABILITY_IDS;

export const GITHUB_CAPABILITIES: readonly GithubCapability[] = [
  { id: ID.appsList, label: "Per-agent Apps list", requirement: "always" },
  {
    id: ID.appCreateManifest,
    label: "Create new App (manifest)",
    requirement: "always",
  },
  {
    id: ID.appAddExisting,
    label: "Add existing App (paste)",
    requirement: "always",
  },
  { id: ID.appEditRemove, label: "Edit/remove App", requirement: "always" },
  {
    id: ID.addAnotherOrgLink,
    label: "Add-another-org link",
    requirement: "always",
  },
  { id: ID.connectButtons, label: "Connect buttons", requirement: "always" },
  {
    id: ID.appInstallations,
    label: "Per-App installations (snapshot)",
    requirement: "always",
  },
  {
    id: ID.repoCrawlCache,
    label: "Repo crawl/cache",
    requirement: "lookup",
  },
  {
    id: ID.systemCronsRepoPicker,
    label: "System-crons repo picker",
    requirement: "lookup",
  },
  {
    id: ID.usernameAccessPreview,
    label: "GitHub username access preview",
    requirement: "lookup",
  },
  {
    id: ID.repoRemovalCheck,
    label: "Repo-removal check",
    requirement: "lookup",
  },
  {
    id: ID.installationReposList,
    label: "Installation repos list",
    requirement: "lookup+installer",
  },
  { id: ID.sync, label: "Sync", requirement: "lookup+installer" },
  {
    id: ID.installOnOrg,
    label: "Install on org",
    requirement: "lookup+installer",
  },
  {
    id: ID.uninstallFromOrg,
    label: "Uninstall from org",
    requirement: "lookup+installer",
  },
];

function disabledReason(
  requirement: GithubCapabilityRequirement,
  state: GithubAppsState,
): string | null {
  if (requirement === "always" || state === "both") return null;
  if (state === "lookup_missing") return LOOKUP_MISSING_REASON;
  return requirement === "lookup+installer" ? LOOKUP_ONLY_REASON : null;
}

export function resolveGithubCapabilities(
  state: GithubAppsState,
): ResolvedGithubCapability[] {
  return GITHUB_CAPABILITIES.map((cap) => {
    const reason = disabledReason(cap.requirement, state);
    return reason === null
      ? { ...cap, status: "available" }
      : { ...cap, status: "disabled", reason };
  });
}

const BY_ID = new Map(GITHUB_CAPABILITIES.map((c) => [c.id, c]));

/** The capability table row for an id (every id has one). */
export function githubCapability(id: GithubCapabilityId): GithubCapability {
  return BY_ID.get(id) as GithubCapability;
}

/**
 * Why a capability is refused for this state, or null when the state allows
 * it. API refusals (Sync, installation repos) read their reason from here.
 */
export function githubCapabilityRefusal(
  id: GithubCapabilityId,
  state: GithubAppsState,
): { state: Exclude<GithubAppsState, "both">; reason: string } | null {
  if (state === "both") return null;
  const reason = disabledReason(githubCapability(id).requirement, state);
  return reason === null ? null : { state, reason };
}

/**
 * The enterprise install/uninstall routes refuse when the installer App row
 * is absent; both need the installer, so both name a lookup+installer
 * capability.
 */
export const INSTALLER_APP_NOT_CONFIGURED_REASON: string =
  "the installer App is not configured";
// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const INSTALLER_REFUSAL_CAPABILITIES = [
  GITHUB_CAPABILITY_IDS.installOnOrg,
  GITHUB_CAPABILITY_IDS.uninstallFromOrg,
] as const;
