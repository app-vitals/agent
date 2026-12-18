/**
 * CFGUX-8.6: the template services allowlist check on save, the Sync applier
 * and the Template/Custom source (unit). The real-database behaviour is in
 * agent-template-services.integration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { agentServicesSource } from "./admin-ui-allowed-services-pages.ts";
import { agentServicesApplier } from "./agent-services-assignment.ts";
import {
  assertTemplateServicesAllowed,
  normalizeTemplateItem,
} from "./agent-templates.ts";
import { UnprocessableEntityError } from "./errors.ts";

const setting = (key: string, value: unknown) => ({
  kind: "setting",
  key,
  payload: { value },
});
const TEXT = "services:\n  db:\n    image: postgres:16\n";

describe("assertTemplateServicesAllowed", () => {
  const preparer = (ok: boolean) => ({
    prepare: async () =>
      ok
        ? { ok: true as const, services: {} }
        : {
            ok: false as const,
            rejection: { error: "not on the allowlist", code: "x" },
          },
  });

  it("accepts services the preparer accepts", async () => {
    await assertTemplateServicesAllowed(
      [setting("services", TEXT)],
      "acct-1",
      preparer(true),
    );
  });

  it("rejects with 422 when the preparer rejects or none is wired", async () => {
    await expect(
      assertTemplateServicesAllowed(
        [setting("services", TEXT)],
        "acct-1",
        preparer(false),
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
    await expect(
      assertTemplateServicesAllowed(
        [setting("services", TEXT)],
        "acct-1",
        undefined,
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
  });

  it("ignores other settings and kinds", async () => {
    await assertTemplateServicesAllowed(
      [
        setting("minConfidence", 80),
        { kind: "env", key: "services", payload: {} },
      ],
      "acct-1",
      undefined,
    );
  });
});

describe("services template item", () => {
  it("accepts parseable text and rejects blank or unparseable text", () => {
    expect(
      normalizeTemplateItem(setting("services", TEXT) as never).payload,
    ).toEqual({ value: TEXT });
    for (const bad of ["", "services: [", 3, null]) {
      expect(() =>
        normalizeTemplateItem(setting("services", bad) as never),
      ).toThrow(UnprocessableEntityError);
    }
  });
});

describe("agentServicesApplier", () => {
  const harness = (failReconcile = false) => {
    const calls = { saves: [] as unknown[], reconciles: [] as unknown[] };
    const deps = {
      agentService: {
        getDetail: async () => ({
          id: "a1",
          name: "agent-1",
          selfHosted: false,
          accountId: "acct-1",
        }),
      },
      servicesPreparer: {
        save: async (_id: string, services: unknown) => {
          calls.saves.push(services);
          return services;
        },
      },
      provisioner: {
        reconcile: async (targets: unknown[]) => {
          calls.reconciles.push(targets);
          if (failReconcile) throw new Error("cluster unreachable");
          return { failed: [] };
        },
      },
    };
    return { deps: deps as never, calls };
  };
  const map = { db: { image: "docker.io/library/postgres@sha256:abc" } };

  it("saves the map and reconciles the workload once", async () => {
    const { deps, calls } = harness();
    expect(await agentServicesApplier(deps)("a1", map)).toBeUndefined();
    expect(calls.saves).toEqual([map]);
    expect(calls.reconciles).toHaveLength(1);
  });

  it("returns the 'services updated' warning when the reconcile fails", async () => {
    const { deps } = harness(true);
    expect(await agentServicesApplier(deps)("a1", map)).toBe(
      "services updated, but reconciling the agent workload failed: cluster unreachable",
    );
  });
});

describe("agentServicesSource", () => {
  const map = { db: { image: "x@sha256:a" } };
  it("is Template only while the agent holds the recorded services", () => {
    expect(agentServicesSource(map, { services: { ...map } })).toBe("template");
    expect(agentServicesSource(map, { services: { other: {} } })).toBe(
      "custom",
    );
    expect(agentServicesSource(null, { services: map })).toBe("custom");
    expect(agentServicesSource(map, null)).toBe("custom");
    expect(agentServicesSource(map, {})).toBe("custom");
  });
});
