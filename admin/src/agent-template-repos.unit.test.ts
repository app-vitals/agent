/**
 * admin/src/agent-template-repos.unit.test.ts
 * CFGUX-8.4: the `repo` item kind: key validation, merge and the add-only
 * comparison against the applied record.
 */

import { describe, expect, it } from "bun:test";
import { AGENT_TEMPLATE_ITEM_KINDS } from "./agent-template-items.ts";
import { mergeTemplateLayers } from "./agent-template-merge.ts";
import {
  appliedRepos,
  assertTemplateRepoKey,
  planTemplateRepos,
  repoNameCollides,
  repoSource,
} from "./agent-template-repos.ts";
import { normalizeTemplateItem } from "./agent-templates.ts";
import { UnprocessableEntityError } from "./errors.ts";

describe("repo item kind", () => {
  it("is a template item kind", () => {
    expect(AGENT_TEMPLATE_ITEM_KINDS).toContain("repo");
  });

  it("accepts org/repo keys and rejects anything else with a 422", () => {
    expect(
      normalizeTemplateItem({ kind: "repo", key: " acme/app ", payload: {} }),
    ).toEqual({ kind: "repo", key: "acme/app", payload: {} });
    for (const key of ["acme", "a/b/c", "/app", "acme/", " / "]) {
      expect(() => assertTemplateRepoKey(key)).toThrow(
        UnprocessableEntityError,
      );
      expect(() =>
        normalizeTemplateItem({ kind: "repo", key, payload: {} }),
      ).toThrow(UnprocessableEntityError);
    }
  });

  it("rejects a payload with fields", () => {
    expect(() =>
      normalizeTemplateItem({
        kind: "repo",
        key: "acme/app",
        payload: { x: 1 },
      }),
    ).toThrow(UnprocessableEntityError);
  });

  it("merges by key, the more specific layer winning", () => {
    const merged = mergeTemplateLayers([
      {
        layer: "account-specialty",
        items: [{ kind: "repo", key: "acme/app", payload: {} }],
      },
      {
        layer: "specialty-default",
        items: [
          { kind: "repo", key: "acme/app", payload: {} },
          { kind: "repo", key: "acme/lib", payload: {} },
        ],
      },
    ]);
    expect([...(merged.repo?.keys() ?? [])].sort()).toEqual([
      "acme/app",
      "acme/lib",
    ]);
    expect(merged.repo?.get("acme/app")?.layer).toBe("account-specialty");
  });
});

describe("planTemplateRepos", () => {
  it("adds only repos missing on the agent and not in the record", () => {
    const plan = planTemplateRepos({
      template: ["a/one", "a/two", "a/three"],
      agent: ["a/one"],
      applied: ["a/two"],
    });
    expect(plan.add).toEqual(["a/three"]);
    expect(plan.removedOnAgent).toEqual(["a/two"]);
    expect(plan.nextApplied).toEqual(["a/two", "a/three"]);
  });

  it("never re-adds a repo removed on the agent", () => {
    const plan = planTemplateRepos({
      template: ["a/one"],
      agent: [],
      applied: ["a/one"],
    });
    expect(plan.add).toEqual([]);
    expect(plan.removedOnAgent).toEqual(["a/one"]);
    expect(plan.nextApplied).toEqual(["a/one"]);
  });

  it("reports a recorded repo no longer in the template, never removing it", () => {
    const plan = planTemplateRepos({
      template: [],
      agent: ["a/old", "a/mine"],
      applied: ["a/old"],
    });
    expect(plan.noLongerInTemplate).toEqual(["a/old"]);
    expect(plan.add).toEqual([]);
    expect(plan.nextApplied).toEqual(["a/old"]);
  });

  it("forgets a dropped repo that is gone from the agent too", () => {
    const plan = planTemplateRepos({
      template: [],
      agent: [],
      applied: ["a/old"],
    });
    expect(plan.noLongerInTemplate).toEqual([]);
    expect(plan.nextApplied).toEqual([]);
  });

  it("leaves a hand-added repo that the template also lists alone", () => {
    const plan = planTemplateRepos({
      template: ["a/one"],
      agent: ["a/one"],
      applied: [],
    });
    expect(plan).toEqual({
      add: [],
      removedOnAgent: [],
      noLongerInTemplate: [],
      nextApplied: [],
    });
  });

  it("skips a repo the canAdd filter refuses", () => {
    const plan = planTemplateRepos({
      template: ["b/app", "a/lib"],
      agent: ["a/app"],
      applied: [],
      canAdd: (r, cur) => !repoNameCollides(r, cur),
    });
    expect(plan.add).toEqual(["a/lib"]);
  });
});

describe("applied list helpers", () => {
  it("reads the list from a record and labels repos", () => {
    const rec = { repos: ["a/one"], minConfidence: 3 };
    expect(appliedRepos(rec)).toEqual(["a/one"]);
    expect(appliedRepos(null)).toEqual([]);
    expect(appliedRepos([])).toEqual([]);
    expect(appliedRepos({ repos: "nope" })).toEqual([]);
    expect(repoSource("a/one", rec)).toBe("template");
    expect(repoSource("a/two", rec)).toBe("custom");
    expect(repoSource("a/one", null)).toBe("custom");
  });
});
