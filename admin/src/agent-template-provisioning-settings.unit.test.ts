/**
 * admin/src/agent-template-provisioning-settings.unit.test.ts
 * resolveProvisioningSettings(): account-over-deployment merge of the
 * provisioning-only setting keys, using a fake Prisma template reader.
 */

import { describe, expect, it } from "bun:test";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";

type FakeTemplate = {
  accountId: string | null;
  specialty: string | null;
  items: Array<{ kind: string; key: string; payload: unknown }>;
};

const TYPE = {
  name: "specialist",
  displayName: "Specialist",
  templatesDir: "workspace/",
  tools: ["Read"],
  requiredEnv: [],
};

function make(templates: FakeTemplate[]) {
  const prisma = {
    agentTemplate: { findMany: async () => templates },
  };
  const registry = {
    tryGetType: (s: string) => (s === TYPE.name ? TYPE : undefined),
  };
  return new AgentTemplateReconcileService(
    prisma as never,
    {} as never,
    registry as never,
  );
}

const setting = (key: string, value: unknown) => ({
  kind: "setting",
  key,
  payload: { value },
});

describe("resolveProvisioningSettings", () => {
  it("returns the deployment value", async () => {
    const svc = make([
      {
        accountId: "a1",
        specialty: null,
        items: [setting("githubAppWorkflows", true)],
      },
    ]);
    expect(
      await svc.resolveProvisioningSettings({
        accountId: "a1",
        specialty: "specialist",
      }),
    ).toEqual({ githubAppWorkflows: true });
  });

  it("lets the account template win over the deployment template", async () => {
    const svc = make([
      {
        accountId: "a1",
        specialty: null,
        items: [setting("githubAppWorkflows", true)],
      },
      {
        accountId: "a1",
        specialty: null,
        items: [setting("githubAppWorkflows", false)],
      },
    ]);
    expect(
      await svc.resolveProvisioningSettings({
        accountId: "a1",
        specialty: "specialist",
      }),
    ).toEqual({ githubAppWorkflows: false });
  });

  it("returns githubAppActions and resolveSettings ignores it", async () => {
    const svc = make([
      {
        accountId: "a1",
        specialty: null,
        items: [setting("githubAppActions", true)],
      },
    ]);
    const scope = { accountId: "a1", specialty: "specialist" };
    expect(await svc.resolveProvisioningSettings(scope)).toEqual({
      githubAppActions: true,
    });
    expect(await svc.resolveSettings(scope)).toEqual({});
  });

  it("returns {} for an unknown specialty", async () => {
    const svc = make([
      {
        accountId: "a1",
        specialty: null,
        items: [setting("githubAppWorkflows", true)],
      },
    ]);
    expect(
      await svc.resolveProvisioningSettings({
        accountId: "a1",
        specialty: "nope",
      }),
    ).toEqual({});
  });

  it("returns only provisioning keys, and resolveSettings skips the new key", async () => {
    const svc = make([
      {
        accountId: "a1",
        specialty: null,
        items: [
          setting("githubAppWorkflows", true),
          setting("restrictSlackToMembers", true),
          setting("githubAppWorkflows2", true),
        ],
      },
    ]);
    const scope = { accountId: "a1", specialty: "specialist" };
    expect(await svc.resolveProvisioningSettings(scope)).toEqual({
      githubAppWorkflows: true,
    });
    expect(await svc.resolveSettings(scope)).toEqual({
      restrictSlackToMembers: true,
    });
  });

  it("resolveSettings returns reviewOnRequest and ignores reviewRetentionDays", async () => {
    const svc = make([
      {
        accountId: "a1",
        specialty: null,
        items: [
          setting("reviewOnRequest", false),
          setting("reviewRetentionDays", true),
        ],
      },
    ]);
    expect(
      await svc.resolveSettings({ accountId: "a1", specialty: "specialist" }),
    ).toEqual({ reviewOnRequest: false });
  });

  it("ignores a non-boolean value", async () => {
    const svc = make([
      {
        accountId: "a1",
        specialty: null,
        items: [setting("githubAppWorkflows", "yes")],
      },
    ]);
    expect(
      await svc.resolveProvisioningSettings({
        accountId: "a1",
        specialty: "specialist",
      }),
    ).toEqual({});
  });
});
