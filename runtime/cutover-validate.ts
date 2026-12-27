/**
 * agent/src/runtime/cutover-validate.ts
 * Validates that a shipwright agent is ready for cutover by checking the
 * runtime API for required credentials and crons.
 *
 * Checks:
 *  - SLACK_BOT_TOKEN reported (informational — absence means a chat-only agent,
 *    which is a supported configuration, so this check never fails)
 *  - GitHub auth credentials present (App: a configured GitHub App with
 *    an id and private key, the installation pin being optional; or PAT:
 *    GH_TOKEN in the runtime credential record or the env bundle)
 *  - At least one cron job configured
 */

import type {
  AgentConfigResponse,
  AgentCronJob,
} from "@app-vitals/agent-admin";
import type { AgentConfigClient } from "./agent-config-client.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CutoverConfigClient extends AgentConfigClient {
  getCrons(agentId: string): Promise<AgentCronJob[]>;
}

export interface CheckResult {
  name: string;
  passed: boolean;
  message: string;
}

// ─── Validation ───────────────────────────────────────────────────────────────

export interface ValidateCutoverOptions {
  /**
   * Names (never values) stored in the agent's runtime credential record. A
   * GH_TOKEN there counts as PAT auth, like the env bundle's copy.
   */
  runtimeCredentialNames?: readonly string[];
}

function hasGitHubAuth(
  env: Record<string, string>,
  apps: AgentConfigResponse["apps"],
  runtimeCredentialNames: readonly string[],
): boolean {
  // The installation pin is optional — installations are discovered.
  const hasAppCreds = (apps ?? []).some((a) => a.appId && a.privateKey);
  const hasPat =
    runtimeCredentialNames.includes("GH_TOKEN") || Boolean(env.GH_TOKEN);
  return hasAppCreds || hasPat;
}

export async function validateCutover(
  client: CutoverConfigClient,
  agentId: string,
  options: ValidateCutoverOptions = {},
): Promise<CheckResult[]> {
  const [config, crons] = await Promise.all([
    client.getConfig(agentId),
    client.getCrons(agentId),
  ]);

  const { env } = config;

  const hasSlack = Boolean(env.SLACK_BOT_TOKEN);
  const hasGithub = hasGitHubAuth(
    env,
    config.apps,
    options.runtimeCredentialNames ?? [],
  );
  const enabledCrons = crons.filter((c) => c.enabled);
  const hasCrons = enabledCrons.length > 0;

  return [
    {
      // Slack is an optional interaction surface, not a requirement: an agent
      // with no Slack credentials runs in offline mode (agent/src/index.ts) and
      // is driven from the admin chat UI instead. Absence is reported, not
      // failed — otherwise every chat-only agent fails cutover by design.
      name: "SLACK_BOT_TOKEN",
      passed: true,
      message: hasSlack
        ? "SLACK_BOT_TOKEN is present"
        : "SLACK_BOT_TOKEN is not set — chat-only agent (interact via /admin/chat)",
    },
    {
      name: "github_auth",
      passed: hasGithub,
      message: hasGithub
        ? "GitHub auth credentials are present"
        : "GitHub auth credentials missing — need GH_TOKEN or a configured GitHub App (id + private key)",
    },
    {
      name: "crons",
      passed: hasCrons,
      message: hasCrons
        ? `${enabledCrons.length} enabled cron job(s) configured`
        : "No enabled cron jobs configured — at least one is required",
    },
  ];
}
