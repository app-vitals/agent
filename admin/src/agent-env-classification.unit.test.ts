/**
 * admin/src/agent-env-classification.unit.test.ts
 *
 * Every env var the platform provisions onto an agent (written by the GitHub
 * and Slack provisioners, or emitted by the agent pod manifest) must be
 * classified for the model's child process: runtime-only (stripped),
 * pass-through secret, or an explicitly listed non-secret system var. A new
 * system-provisioned var that is not classified fails here, so it cannot reach
 * the child env by default. (Lives in admin: admin may import lib, not the
 * reverse.)
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHILD_ALLOWED_SECRET_ENV_VARS,
  MAPPED_ENV_VARS,
  RUNTIME_ONLY_ENV_VARS,
} from "@app-vitals/agent-lib/child-env";
import {
  type AgentDeploymentOpts,
  buildAgentDeploymentManifest,
} from "./agent-manifest.ts";

/** Non-secret vars the platform provisions: ids, slugs, URLs, paths, flags. */
const NON_SECRET_SYSTEM_ENV_VARS: readonly string[] = [
  // GitHub provisioner
  "GH_APP_ID",
  "GH_APP_CLIENT_ID",
  "GH_APP_SLUG",
  "GH_APP_INSTALLATION_ID",
  // Slack provisioner
  "SLACK_APP_ID",
  "SLACK_CLIENT_ID",
  // Pod manifest
  "SHIPWRIGHT_AGENT_ID",
  "SHIPWRIGHT_API_URL",
  "SHIPWRIGHT_HEALTH_PORT",
  "AGENT_HOME",
  "SHIPWRIGHT_REPO_DIR",
  "SHIPWRIGHT_WORKTREE_DIR",
  "SHIPWRIGHT_TASK_STORE_URL",
  "SHIPWRIGHT_CHAT_SERVICE_URL",
  "WHISPER_SERVICE_URL",
  "ELEVENLABS_VOICE_ID",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_WORKSPACE_ID",
];

const classified = new Set<string>([
  ...RUNTIME_ONLY_ENV_VARS,
  ...CHILD_ALLOWED_SECRET_ENV_VARS,
  ...MAPPED_ENV_VARS,
  ...NON_SECRET_SYSTEM_ENV_VARS,
]);

/** Every env name the pod manifest emits with all optional wiring switched on. */
function manifestEnvNames(): string[] {
  const opts: AgentDeploymentOpts = {
    agentId: "agent-1",
    namespace: "ns",
    image: "img",
    imageTag: "t",
    apiUrl: "http://admin.svc",
    pvcName: "pvc",
    secretName: "secret",
    serviceIntegrations: [
      {
        tokenEnv: "SHIPWRIGHT_TASK_STORE_TOKEN",
        urlEnv: "SHIPWRIGHT_TASK_STORE_URL",
        secretKey: "task-store-token",
        url: "http://task-store.svc",
      },
    ],
    chatServiceUrl: "http://chat.svc",
    voice: {
      whisperServiceUrl: "http://whisper.svc",
      groqApiKey: "g",
      elevenLabsApiKey: "e",
      voiceId: "v",
    },
    anthropicFederation: {
      serviceAccountName: "sa",
      ruleId: "r",
      organizationId: "o",
      serviceAccountId: "s",
      workspaceId: "w",
      audience: "a",
      expirationSeconds: 3600,
    },
  };
  const env =
    buildAgentDeploymentManifest(opts).spec.template.spec.containers[0].env;
  return (env ?? []).map((e) => e.name);
}

/** Every GH_* / SLACK_* name the provisioner sources mention (writes and reads). */
function provisionerEnvNames(): string[] {
  const names = new Set<string>();
  for (const file of [
    "github-provisioning-service.ts",
    "slack-provisioning-service.ts",
  ]) {
    const src = readFileSync(join(import.meta.dir, file), "utf-8");
    for (const m of src.matchAll(/\b(?:GH|SLACK)_[A-Z0-9]+(?:_[A-Z0-9]+)*\b/g))
      names.add(m[0]);
  }
  return [...names];
}

describe("system-provisioned agent env classification", () => {
  it("collects a non-trivial set from each source", () => {
    expect(manifestEnvNames()).toContain("SHIPWRIGHT_AGENT_API_KEY");
    expect(manifestEnvNames()).toContain("GROQ_API_KEY");
    expect(provisionerEnvNames()).toContain("GH_APP_PRIVATE_KEY");
    expect(provisionerEnvNames()).toContain("SLACK_APP_TOKEN");
  });

  it.each(manifestEnvNames())("manifest env %s is classified", (name) => {
    expect(classified.has(name)).toBe(true);
  });

  it.each(provisionerEnvNames())("provisioner env %s is classified", (name) => {
    expect(classified.has(name)).toBe(true);
  });

  it("classifies every Slack var the Slack flow stores", () => {
    for (const name of [
      "SLACK_BOT_TOKEN",
      "SLACK_APP_TOKEN",
      "SLACK_APP_ID",
      "SLACK_CLIENT_ID",
      "SLACK_CLIENT_SECRET",
      "SLACK_SIGNING_SECRET",
    ])
      expect(classified.has(name)).toBe(true);
  });

  it("keeps the non-secret list disjoint from the secret lists", () => {
    const secretish = new Set<string>([
      ...RUNTIME_ONLY_ENV_VARS,
      ...CHILD_ALLOWED_SECRET_ENV_VARS,
      ...MAPPED_ENV_VARS,
    ]);
    for (const name of NON_SECRET_SYSTEM_ENV_VARS)
      expect(secretish.has(name)).toBe(false);
  });
});
