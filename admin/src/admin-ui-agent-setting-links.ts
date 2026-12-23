// Role-aware cross-links from an agent's cards to the page that governs the
// setting. Pure: the caller decides whether the viewer can configure the
// account (an account owner or platform admin) and passes that flag; a
// viewer who cannot gets no links at all.

import { ADMIN_ALLOWED_SERVICES_PATH } from "./admin-ui-allowed-services-pages.ts";
import { ADMIN_GITHUB_ENTERPRISE_PATH } from "./admin-ui-github-enterprise-pages.ts";
import {
  ADMIN_IMAGES_PATH,
  ADMIN_REGISTRIES_PATH,
} from "./admin-ui-images-pages.ts";
import type {
  AgentSettingLink,
  AgentSettingLinkKey,
} from "./admin-ui-setting-link-render.ts";
import { ADMIN_SLACK_CONFIG_TOKEN_PATH } from "./admin-ui-slack-config-token-pages.ts";
import { ADMIN_TEMPLATES_PATH } from "./admin-ui-templates-pages.ts";

/** Links per card; a key is absent when the viewer gets none for it. */
export type AgentSettingLinks = Partial<
  Record<AgentSettingLinkKey, readonly AgentSettingLink[]>
>;

export interface AgentSettingLinkScope {
  accountId?: string | null;
  specialty: string;
}

/**
 * Which target pages are registered in this deployment; a link to an
 * unregistered page would 404, so it is left out. Every flag defaults to true.
 */
export interface AgentSettingLinkAvailability {
  slackConfigToken?: boolean;
  githubEnterprise?: boolean;
  allowedServices?: boolean;
  images?: boolean;
  templates?: boolean;
}

function withQuery(path: string, params: Record<string, string>): string {
  const qs = new URLSearchParams(params).toString();
  return qs ? `${path}?${qs}` : path;
}

export function agentSettingLinks(
  canConfigureAccount: boolean,
  scope: AgentSettingLinkScope,
  available: AgentSettingLinkAvailability = {},
): AgentSettingLinks {
  if (!canConfigureAccount) return {};
  const on = (flag: boolean | undefined) => flag !== false;
  const account: Record<string, string> = scope.accountId
    ? { accountId: scope.accountId }
    : {};
  const templateScope = { ...account, specialty: scope.specialty };
  const all: AgentSettingLinks = {
    slack: [
      {
        text: "Slack config token for this account",
        href: withQuery(ADMIN_SLACK_CONFIG_TOKEN_PATH, account),
      },
    ],
    envTemplate: [
      {
        text: "Set for every agent of this type",
        href: `${withQuery(ADMIN_TEMPLATES_PATH, { ...templateScope, section: "environment" })}#template-section-environment`,
      },
    ],
    githubEnterprise: [
      {
        text: "GitHub Enterprise settings",
        href: withQuery(ADMIN_GITHUB_ENTERPRISE_PATH, account),
      },
    ],
    services: [
      {
        text: "Allowed services for this account",
        href: withQuery(ADMIN_ALLOWED_SERVICES_PATH, account),
      },
    ],
    image: [
      { text: "Images", href: withQuery(ADMIN_IMAGES_PATH, account) },
      { text: "Registries", href: withQuery(ADMIN_REGISTRIES_PATH, account) },
    ],
    template: [
      {
        text: "Edit the template for this agent type",
        href: withQuery(ADMIN_TEMPLATES_PATH, templateScope),
      },
    ],
  };
  const gated: Record<AgentSettingLinkKey, boolean> = {
    slack: on(available.slackConfigToken),
    envTemplate: on(available.templates),
    githubEnterprise: on(available.githubEnterprise),
    services: on(available.allowedServices),
    image: on(available.images),
    template: on(available.templates),
  };
  return Object.fromEntries(
    Object.entries(all).filter(([k]) => gated[k as AgentSettingLinkKey]),
  );
}
