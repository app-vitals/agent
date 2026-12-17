import { describe, expect, it } from "bun:test";
import {
  buildDeletionClients,
  buildProvisioner,
  checkEncryptionKeyForProduction,
  platformCredentialRouteUrls,
  resolveStartupReconcileMode,
} from "./admin-boot-config.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import {
  HttpChatServiceProvisioningClient,
  NoopChatServiceProvisioningClient,
} from "./chat-service-provisioning-client.ts";
import type { ServiceIntegration } from "./service-integration.ts";

describe("buildDeletionClients", () => {
  it("returns a no-op client when nothing is configured", () => {
    const { chatService } = buildDeletionClients({});
    expect(chatService).toBeInstanceOf(NoopChatServiceProvisioningClient);
  });

  it("needs both the URL and the admin token for the real client", () => {
    const { chatService } = buildDeletionClients({
      SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN: "chat-admin",
    });
    expect(chatService).toBeInstanceOf(NoopChatServiceProvisioningClient);
  });

  it("builds the real client when fully configured, independent of K8s provisioning", () => {
    const { chatService } = buildDeletionClients({
      SHIPWRIGHT_CHAT_SERVICE_URL: "http://chat.test",
      SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN: "chat-admin",
    });
    expect(chatService).toBeInstanceOf(HttpChatServiceProvisioningClient);
  });
});

describe("buildProvisioner pod label configuration", () => {
  it("rejects invalid labels during admin boot when provisioning is enabled", () => {
    expect(() =>
      buildProvisioner(
        {
          SHIPWRIGHT_K8S_PROVISIONING: "enabled",
          SHIPWRIGHT_K8S_AGENT_POD_LABELS: '{"app.kubernetes.io/name":"wrong"}',
        },
        {} as AgentTokenService,
      ),
    ).toThrow("reserved key");
  });
});

describe("buildProvisioner tenant pod restrictions", () => {
  const config = (env: Record<string, string>) =>
    (
      buildProvisioner(
        { SHIPWRIGHT_K8S_PROVISIONING: "enabled", ...env },
        {} as AgentTokenService,
      ) as unknown as { config: { tenantPodRestrictions?: boolean } }
    ).config;

  it("are on only when SHIPWRIGHT_SELF_SERVE_ENABLED is exactly enabled", () => {
    expect(
      config({ SHIPWRIGHT_SELF_SERVE_ENABLED: "enabled" })
        .tenantPodRestrictions,
    ).toBe(true);
  });

  it.each(["", "true", "disabled"])(
    "are off for SHIPWRIGHT_SELF_SERVE_ENABLED=%p and when unset",
    (value) => {
      expect(
        config({ SHIPWRIGHT_SELF_SERVE_ENABLED: value }).tenantPodRestrictions,
      ).toBe(false);
      expect(config({}).tenantPodRestrictions).toBe(false);
    },
  );
});

describe("checkEncryptionKeyForProduction", () => {
  const KEY = "a".repeat(64);

  it("throws in production without a key or opt-out, telling how to generate one", () => {
    expect(() =>
      checkEncryptionKeyForProduction({ NODE_ENV: "production" }),
    ).toThrow(/openssl rand -hex 32/);
  });

  it("does not accept anything but 'true' as the opt-out", () => {
    expect(() =>
      checkEncryptionKeyForProduction({
        NODE_ENV: "production",
        SHIPWRIGHT_ALLOW_PLAINTEXT_ENV: "1",
      }),
    ).toThrow();
  });

  it("starts with a warning in production when the opt-out is set", () => {
    const r = checkEncryptionKeyForProduction({
      NODE_ENV: "production",
      SHIPWRIGHT_ALLOW_PLAINTEXT_ENV: "true",
    });
    expect(r.warning).toContain("SHIPWRIGHT_ALLOW_PLAINTEXT_ENV");
  });

  it("is unchanged outside production without a key", () => {
    expect(
      checkEncryptionKeyForProduction({ NODE_ENV: "development" }),
    ).toEqual({});
    expect(checkEncryptionKeyForProduction({})).toEqual({});
  });

  it("is unchanged in production with a key", () => {
    expect(
      checkEncryptionKeyForProduction({
        NODE_ENV: "production",
        SHIPWRIGHT_ENCRYPTION_KEY: KEY,
      }),
    ).toEqual({});
  });
});

describe("platformCredentialRouteUrls", () => {
  const integration = (urlEnv: string, url?: string) =>
    ({
      name: urlEnv,
      tokenEnv: `${urlEnv}_TOKEN`,
      urlEnv,
      secretKey: "k",
      ...(url ? { url } : {}),
    }) as unknown as ServiceIntegration;
  const ENV = {
    SHIPWRIGHT_K8S_PROVISIONING: "enabled",
    SHIPWRIGHT_API_URL: "http://admin.ns.svc:3001",
    SHIPWRIGHT_CHAT_SERVICE_URL: "http://chat.ns.svc:3000",
    SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN: "chat-admin",
  };
  const INTEGRATIONS = [
    integration("OTHER_URL", "http://other.ns.svc"),
    integration("SHIPWRIGHT_TASK_STORE_URL", "http://task-store.ns.svc:4000"),
  ];

  it("takes the same values the provisioner injects into the pod", () => {
    const provisioner = buildProvisioner(
      ENV,
      {} as AgentTokenService,
      undefined,
      INTEGRATIONS,
    ) as unknown as {
      config: {
        apiUrl: string;
        chatServiceUrl?: string;
        serviceIntegrations?: ServiceIntegration[];
      };
    };
    const urls = platformCredentialRouteUrls(ENV, INTEGRATIONS);
    expect(urls).toEqual({
      adminUrl: provisioner.config.apiUrl,
      taskStoreUrl: provisioner.config.serviceIntegrations?.find(
        (i) => i.urlEnv === "SHIPWRIGHT_TASK_STORE_URL",
      )?.url,
      chatUrl: provisioner.config.chatServiceUrl,
    });
    expect(urls.taskStoreUrl).toBe("http://task-store.ns.svc:4000");
  });

  it("leaves out what the pod does not receive", () => {
    expect(
      platformCredentialRouteUrls(
        { SHIPWRIGHT_CHAT_SERVICE_URL: "http://chat.ns.svc:3000" },
        [integration("SHIPWRIGHT_TASK_STORE_URL")],
      ),
    ).toEqual({});
  });
});

describe("buildProvisioner read-only root filesystem", () => {
  const config = (env: Record<string, string>) =>
    (
      buildProvisioner(
        { SHIPWRIGHT_K8S_PROVISIONING: "enabled", ...env },
        {} as AgentTokenService,
      ) as unknown as { config: { readOnlyRootFilesystem?: boolean } }
    ).config;

  it("is on only when SHIPWRIGHT_K8S_AGENT_READ_ONLY_ROOTFS is exactly enabled", () => {
    expect(
      config({ SHIPWRIGHT_K8S_AGENT_READ_ONLY_ROOTFS: "enabled" })
        .readOnlyRootFilesystem,
    ).toBe(true);
  });

  it.each(["", "true", "disabled"])("is off for %p and when unset", (value) => {
    expect(
      config({ SHIPWRIGHT_K8S_AGENT_READ_ONLY_ROOTFS: value })
        .readOnlyRootFilesystem,
    ).toBeUndefined();
    expect(config({}).readOnlyRootFilesystem).toBeUndefined();
  });
});

describe("resolveStartupReconcileMode", () => {
  it("defaults to policy when unset or empty", () => {
    expect(resolveStartupReconcileMode({})).toBe("policy");
    expect(
      resolveStartupReconcileMode({
        SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE: "",
      }),
    ).toBe("policy");
  });

  it("accepts policy and full", () => {
    expect(
      resolveStartupReconcileMode({
        SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE: "policy",
      }),
    ).toBe("policy");
    expect(
      resolveStartupReconcileMode({
        SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE: "full",
      }),
    ).toBe("full");
  });

  it("allows full in explicit shared identity mode", () => {
    expect(
      resolveStartupReconcileMode({
        SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE: "full",
        SHIPWRIGHT_K8S_AGENT_ANTHROPIC_FEDERATION_IDENTITY_MODE: "shared",
      }),
    ).toBe("full");
  });

  it("throws on an unknown value", () => {
    expect(() =>
      resolveStartupReconcileMode({
        SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE: "images",
      }),
    ).toThrow(/must be "policy" or "full", got "images"/);
  });

  it("refuses full in perAgent identity mode", () => {
    expect(() =>
      resolveStartupReconcileMode({
        SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE: "full",
        SHIPWRIGHT_K8S_AGENT_ANTHROPIC_FEDERATION_IDENTITY_MODE: "perAgent",
      }),
    ).toThrow(/not supported with .*IDENTITY_MODE=perAgent/);
  });

  it("keeps policy mode valid in perAgent identity mode", () => {
    expect(
      resolveStartupReconcileMode({
        SHIPWRIGHT_K8S_AGENT_ANTHROPIC_FEDERATION_IDENTITY_MODE: "perAgent",
      }),
    ).toBe("policy");
  });
});
