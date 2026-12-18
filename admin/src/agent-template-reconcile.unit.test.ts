/**
 * admin/src/agent-template-reconcile.unit.test.ts
 * The pure parts of the no-write preview and one-off sync: the shared setting
 * drift computation, the left-alone counting, and the result shape with a
 * fake prisma.
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { classifyTemplateSettings } from "./agent-template-fields.ts";
import type { MergedTemplate } from "./agent-template-merge.ts";
import {
  AgentTemplateReconcileService,
  leftAloneCounts,
  type TemplateLeftAloneRows,
} from "./agent-template-reconcile.ts";
import { NotFoundError } from "./errors.ts";
import type { TokenCrypto } from "./token-crypto.ts";

describe("classifyTemplateSettings", () => {
  const actions = (
    agent: Record<string, unknown>,
    wanted: Record<string, unknown>,
    applied: unknown,
  ) =>
    classifyTemplateSettings(agent, wanted, applied).map((c) => [
      c.key,
      c.action,
    ]);

  it("is unchanged when the agent and the record match the template", () => {
    expect(
      actions(
        { restrictSlackToMembers: true, reviewOnRequest: false },
        { restrictSlackToMembers: true, reviewOnRequest: false },
        { restrictSlackToMembers: true, reviewOnRequest: false },
      ),
    ).toEqual([
      ["restrictSlackToMembers", "unchanged"],
      ["reviewOnRequest", "unchanged"],
    ]);
    expect(actions({ restrictSlackToMembers: false }, {}, null)).toEqual([]);
  });

  it("applies only the key whose agent value still equals the record", () => {
    expect(
      actions(
        { restrictSlackToMembers: false, reviewOnRequest: true },
        { restrictSlackToMembers: true, reviewOnRequest: false },
        { restrictSlackToMembers: false, reviewOnRequest: false },
      ),
    ).toEqual([
      ["restrictSlackToMembers", "apply"],
      ["reviewOnRequest", "leave"],
    ]);
  });

  it("leaves a differing value alone and adopts a matching one when there is no record", () => {
    expect(
      actions(
        { restrictSlackToMembers: false },
        { restrictSlackToMembers: true },
        null,
      ),
    ).toEqual([["restrictSlackToMembers", "leave"]]);
    // an unset reviewOnRequest reads as true, so a matching template adopts
    expect(
      actions(
        { restrictSlackToMembers: false },
        { reviewOnRequest: true },
        null,
      ),
    ).toEqual([["reviewOnRequest", "adopt"]]);
    expect(
      actions(
        { restrictSlackToMembers: false },
        { reviewOnRequest: false },
        null,
      ),
    ).toEqual([["reviewOnRequest", "leave"]]);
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

  it("counts custom MCP server rows only when they are passed (CFGUX-10.3)", () => {
    const m = {
      ...merged,
      mcpServer: keys("docs", "slack"),
    } as unknown as MergedTemplate;
    const empty = { env: [], tool: [], plugin: [], cron: [], marketplace: [] };
    expect(leftAloneCounts(m, new Set(), empty).mcpServer).toBeUndefined();
    expect(
      leftAloneCounts(m, new Set(), {
        ...empty,
        mcpServer: [
          { name: "docs", source: "custom" },
          { name: "slack", source: "template" },
          { name: "mine", source: "custom" },
        ],
      }).mcpServer,
    ).toBe(1);
  });

  it("counts custom credential route rows only when they are passed (CFGUX-10.5)", () => {
    const m = {
      ...merged,
      credentialRoute: keys("widgets", "mirror"),
    } as unknown as MergedTemplate;
    const empty = { env: [], tool: [], plugin: [], cron: [], marketplace: [] };
    expect(
      leftAloneCounts(m, new Set(), empty).credentialRoute,
    ).toBeUndefined();
    expect(
      leftAloneCounts(m, new Set(), {
        ...empty,
        credentialRoute: [
          { name: "widgets", source: "custom" },
          { name: "mirror", source: "template" },
          { name: "mine", source: "custom" },
        ],
      }).credentialRoute,
    ).toBe(1);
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
        settings: [],
        leftAlone: { env: 0, tool: 0, plugin: 0, cron: 0, marketplace: 0 },
        conflicts: [],
      });
      const sync = await svc.sync("a1");
      expect(sync.status).toBe("unknown_specialty");
      expect(sync.settings).toEqual([]);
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
