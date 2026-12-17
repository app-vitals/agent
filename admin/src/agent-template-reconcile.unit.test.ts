/**
 * admin/src/agent-template-reconcile.unit.test.ts
 * The pure parts of the no-write preview and one-off sync: the shared setting
 * drift computation, the left-alone counting, and the result shape with a
 * fake prisma.
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { computeTemplateSettingDrift } from "./agent-template-items.ts";
import type { MergedTemplate } from "./agent-template-merge.ts";
import {
  AgentTemplateReconcileService,
  leftAloneCounts,
  type TemplateLeftAloneRows,
} from "./agent-template-reconcile.ts";
import { NotFoundError } from "./errors.ts";
import type { TokenCrypto } from "./token-crypto.ts";

describe("computeTemplateSettingDrift", () => {
  it("reports nothing when the agent matches the template", () => {
    expect(
      computeTemplateSettingDrift(
        { restrictSlackToMembers: true, reviewOnRequest: false },
        { restrictSlackToMembers: true, reviewOnRequest: false },
      ),
    ).toEqual([]);
    expect(
      computeTemplateSettingDrift({ restrictSlackToMembers: false }, {}),
    ).toEqual([]);
  });

  it("reports only the key that differs", () => {
    expect(
      computeTemplateSettingDrift(
        { restrictSlackToMembers: false, reviewOnRequest: true },
        { restrictSlackToMembers: true, reviewOnRequest: true },
      ),
    ).toEqual([
      { key: "restrictSlackToMembers", agentValue: false, templateValue: true },
    ]);
  });

  it("treats an unset reviewOnRequest as true", () => {
    expect(
      computeTemplateSettingDrift(
        { restrictSlackToMembers: false },
        { reviewOnRequest: false },
      ),
    ).toEqual([
      { key: "reviewOnRequest", agentValue: true, templateValue: false },
    ]);
    expect(
      computeTemplateSettingDrift(
        { restrictSlackToMembers: false },
        { reviewOnRequest: true },
      ),
    ).toEqual([]);
  });

  it("ignores a template value that is not a boolean", () => {
    expect(
      computeTemplateSettingDrift(
        { restrictSlackToMembers: false, reviewOnRequest: true },
        {
          restrictSlackToMembers: "yes",
          reviewOnRequest: undefined,
        } as unknown as Record<string, boolean>,
      ),
    ).toEqual([]);
  });
});

const keys = (...k: string[]) => new Map(k.map((x) => [x, {}]));

describe("leftAloneCounts", () => {
  const merged = {
    env: keys("A", "PATH_LIKE"),
    tool: keys("Bash"),
    plugin: keys("p@m"),
    cron: keys("digest", "sys"),
    marketplace: keys("mk"),
  } as unknown as MergedTemplate;

  it("counts custom rows for template-defined keys only", () => {
    const rows: TemplateLeftAloneRows = {
      env: [
        { key: "A", source: "custom" },
        { key: "A2", source: "custom" },
        { key: "PATH_LIKE", source: "template" },
      ],
      tool: [
        { pattern: "Bash", source: "custom" },
        { pattern: "Read", source: "custom" },
      ],
      plugin: [
        { name: "p@m", source: "custom" },
        { name: "p@m2", source: "custom" },
      ],
      cron: [
        { name: "digest", source: "custom", system: false },
        { name: "digest", source: "template", system: false },
        { name: "sys", source: "custom", system: false },
        { name: "digest", source: "custom", system: true },
        { name: null, source: "custom", system: false },
      ],
      marketplace: [
        { name: "mk", rowSource: "custom" },
        { name: "mk", rowSource: "template" },
        { name: "other", rowSource: "custom" },
      ],
    };
    expect(leftAloneCounts(merged, new Set(["sys"]), rows)).toEqual({
      env: 1,
      tool: 1,
      plugin: 1,
      cron: 1,
      marketplace: 1,
    });
  });

  it("excludes denylisted env keys", () => {
    const m = { ...merged, env: keys("GH_TOKEN") } as unknown as MergedTemplate;
    const rows: TemplateLeftAloneRows = {
      env: [{ key: "gh_token", source: "custom" }],
      tool: [],
      plugin: [],
      cron: [],
      marketplace: [],
    };
    expect(leftAloneCounts(m, new Set(), rows).env).toBe(0);
  });
});

describe("preview / sync result shape (fake prisma)", () => {
  const crypto = {} as unknown as TokenCrypto;
  const registry = { tryGetType: () => undefined };

  function fake(agent: { specialty: string } | null): PrismaClient {
    const tx = {
      $queryRaw: async () => [],
      agent: {
        findUnique: async () =>
          agent && {
            ...agent,
            accountId: null,
            templateDetached: true,
          },
        update: async () => {
          throw new Error("must not write");
        },
      },
    };
    return {
      $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    } as unknown as PrismaClient;
  }

  it("an unknown specialty yields an empty, zeroed preview and sync", async () => {
    const svc = new AgentTemplateReconcileService(
      fake({ specialty: "nope" }),
      crypto,
      registry,
    );
    const quiet = console.error;
    console.error = () => {};
    try {
      const preview = await svc.preview("a1");
      expect(preview).toMatchObject({
        agentId: "a1",
        status: "unknown_specialty",
        settingDrift: [],
        leftAlone: { env: 0, tool: 0, plugin: 0, cron: 0, marketplace: 0 },
        conflicts: [],
      });
      const sync = await svc.sync("a1");
      expect(sync.status).toBe("unknown_specialty");
      expect(sync.settingDrift).toEqual([]);
    } finally {
      console.error = quiet;
    }
  });

  it("real errors propagate instead of being swallowed as a rollback", async () => {
    const svc = new AgentTemplateReconcileService(fake(null), crypto, registry);
    await expect(svc.preview("missing")).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.sync("missing")).rejects.toBeInstanceOf(NotFoundError);
  });
});
