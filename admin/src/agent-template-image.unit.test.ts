/**
 * CFGUX-8.5: the template image account check and the shared image
 * assignment (unit). The real-database behaviour is in
 * agent-template-image.integration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import {
  agentImageApplier,
  assignAgentImage,
} from "./agent-image-assignment.ts";
import {
  assertTemplateImagesInAccount,
  normalizeTemplateItem,
} from "./agent-templates.ts";
import { NotFoundError, UnprocessableEntityError } from "./errors.ts";

const setting = (key: string, value: unknown) => ({
  kind: "setting",
  key,
  payload: { value },
});

/** An image service holding `own` images for account "acct-1". */
const images = (own: string[]) => ({
  get: async (accountId: string, id: string) => {
    if (accountId !== "acct-1" || !own.includes(id)) {
      throw new NotFoundError("Image not found");
    }
    return { id } as never;
  },
});

describe("assertTemplateImagesInAccount", () => {
  it("accepts an image of the template's account", async () => {
    await assertTemplateImagesInAccount(
      [setting("imageId", "img-1")],
      "acct-1",
      images(["img-1"]),
    );
  });

  it("rejects an image of another account, an unknown image and a deleted one with 422", async () => {
    for (const [accountId, id] of [
      ["acct-2", "img-1"],
      ["acct-1", "img-other"],
    ] as const) {
      await expect(
        assertTemplateImagesInAccount(
          [setting("imageId", id)],
          accountId,
          images(["img-1"]),
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityError);
    }
  });

  it("rejects with 422 when no image service is wired", async () => {
    await expect(
      assertTemplateImagesInAccount(
        [setting("imageId", "img-1")],
        "acct-1",
        undefined,
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
  });

  it("ignores other settings and kinds, and rethrows a lookup failure", async () => {
    await assertTemplateImagesInAccount(
      [
        setting("minConfidence", 80),
        { kind: "env", key: "imageId", payload: {} },
      ],
      "acct-1",
      undefined,
    );
    await expect(
      assertTemplateImagesInAccount([setting("imageId", "img-1")], "acct-1", {
        get: async () => {
          throw new Error("db down");
        },
      }),
    ).rejects.toThrow("db down");
  });
});

describe("imageId template item", () => {
  it("accepts an id and rejects a blank, padded or non-string value", () => {
    expect(
      normalizeTemplateItem(setting("imageId", "img-1") as never).payload,
    ).toEqual({ value: "img-1" });
    for (const bad of ["", " img-1", true, 3, null]) {
      expect(() =>
        normalizeTemplateItem(setting("imageId", bad) as never),
      ).toThrow(UnprocessableEntityError);
    }
  });
});

describe("assignAgentImage", () => {
  function harness(opts: { previous: string | null; failReconcile?: boolean }) {
    const calls = { updates: [] as unknown[], reconciles: [] as unknown[] };
    const agent = {
      id: "a1",
      name: "agent-1",
      selfHosted: false,
      accountId: "acct-1",
    };
    const deps = {
      agentService: {
        getDetail: async () => ({ ...agent, imageId: opts.previous }),
        updateSelfHosted: async (_id: string, input: unknown) => {
          calls.updates.push(input);
          return agent;
        },
      },
      provisioner: {
        reconcile: async (targets: unknown[]) => {
          calls.reconciles.push(targets);
          if (opts.failReconcile) throw new Error("cluster unreachable");
          return { failed: [] };
        },
      },
    };
    return { deps: deps as never, calls };
  }

  it("updates the image and reconciles the workload once when it changed", async () => {
    const { deps, calls } = harness({ previous: "img-old" });
    expect(await assignAgentImage(deps, "a1", "img-new")).toBeUndefined();
    expect(calls.updates).toEqual([{ imageId: "img-new" }]);
    expect(calls.reconciles).toHaveLength(1);
  });

  it("does not reconcile when the image is unchanged", async () => {
    const { deps, calls } = harness({ previous: "img-1" });
    await assignAgentImage(deps, "a1", "img-1");
    expect(calls.reconciles).toHaveLength(0);
  });

  it("returns the 'image updated' warning when the reconcile fails, and the applier forwards it", async () => {
    const { deps } = harness({ previous: null, failReconcile: true });
    const warning = await assignAgentImage(deps, "a1", "img-1");
    expect(warning).toBe(
      "image updated, but reconciling the agent workload failed: cluster unreachable",
    );
    expect(await agentImageApplier(deps)("a1", "img-1")).toBe(warning);
  });
});
