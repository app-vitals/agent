/**
 * admin/src/agent-template-members.unit.test.ts
 * CFGUX-10.2: the `member` item kind: key validation, merge and the add-only
 * comparison against the applied record.
 */

import { describe, expect, it } from "bun:test";
import { AGENT_TEMPLATE_ITEM_KINDS } from "./agent-template-items.ts";
import {
  appliedMembers,
  assertTemplateMemberKey,
  memberSource,
  planTemplateMembers,
  sameMemberList,
} from "./agent-template-members.ts";
import { mergeTemplateLayers } from "./agent-template-merge.ts";
import { normalizeTemplateItem } from "./agent-templates.ts";
import { UnprocessableEntityError } from "./errors.ts";

describe("member item kind", () => {
  it("is a template item kind", () => {
    expect(AGENT_TEMPLATE_ITEM_KINDS).toContain("member");
  });

  it("lowercases a valid email key and rejects anything else with a 422", () => {
    expect(
      normalizeTemplateItem({
        kind: "member",
        key: " Pat@Example.COM ",
        payload: {},
      }),
    ).toEqual({ kind: "member", key: "pat@example.com", payload: {} });
    for (const key of [
      "pat",
      "pat@",
      "@example.com",
      "a b@example.com",
      "p@x",
    ]) {
      expect(() => assertTemplateMemberKey(key)).toThrow(
        UnprocessableEntityError,
      );
      expect(() =>
        normalizeTemplateItem({ kind: "member", key, payload: {} }),
      ).toThrow(UnprocessableEntityError);
    }
  });

  it("rejects a payload with fields", () => {
    expect(() =>
      normalizeTemplateItem({
        kind: "member",
        key: "pat@example.com",
        payload: { role: "x" },
      }),
    ).toThrow(UnprocessableEntityError);
  });

  it("merges by key, the more specific layer winning", () => {
    const merged = mergeTemplateLayers([
      {
        layer: "account-specialty",
        items: [{ kind: "member", key: "a@example.com", payload: {} }],
      },
      {
        layer: "specialty-default",
        items: [
          { kind: "member", key: "a@example.com", payload: {} },
          { kind: "member", key: "b@example.com", payload: {} },
        ],
      },
    ]);
    expect([...(merged.member?.keys() ?? [])].sort()).toEqual([
      "a@example.com",
      "b@example.com",
    ]);
    expect(merged.member?.get("a@example.com")?.layer).toBe(
      "account-specialty",
    );
  });
});

describe("appliedMembers / memberSource", () => {
  it("reads the list, empty when absent or malformed", () => {
    expect(appliedMembers({ members: ["a@example.com", 3] })).toEqual([
      "a@example.com",
    ]);
    expect(appliedMembers(null)).toEqual([]);
    expect(appliedMembers([])).toEqual([]);
    expect(appliedMembers({ members: "x" })).toEqual([]);
  });

  it("labels Template for an applied email (case-insensitive), else Custom", () => {
    const rec = { members: ["a@example.com"] };
    expect(memberSource("A@Example.com", rec)).toBe("template");
    expect(memberSource("b@example.com", rec)).toBe("custom");
    expect(memberSource("a@example.com", null)).toBe("custom");
  });
});

describe("planTemplateMembers", () => {
  const base = { template: [], agent: [], applied: [] };

  it("adds a missing template member that was never applied", () => {
    const p = planTemplateMembers({
      ...base,
      template: ["a@example.com", "b@example.com"],
      agent: ["a@example.com"],
    });
    expect(p.add).toEqual(["b@example.com"]);
    expect(p.nextApplied).toEqual(["b@example.com"]);
  });

  it("leaves a member removed on the agent alone", () => {
    const p = planTemplateMembers({
      template: ["a@example.com"],
      agent: [],
      applied: ["a@example.com"],
    });
    expect(p.add).toEqual([]);
    expect(p.removedOnAgent).toEqual(["a@example.com"]);
    expect(p.nextApplied).toEqual(["a@example.com"]);
  });

  it("reports a dropped member still on the agent, never removing it", () => {
    const p = planTemplateMembers({
      template: [],
      agent: ["a@example.com"],
      applied: ["a@example.com"],
    });
    expect(p.noLongerInTemplate).toEqual(["a@example.com"]);
    expect(p.nextApplied).toEqual(["a@example.com"]);
  });

  it("forgets a dropped member that is gone from the agent", () => {
    const p = planTemplateMembers({
      template: [],
      agent: [],
      applied: ["a@example.com"],
    });
    expect(p.nextApplied).toEqual([]);
  });

  it("reports an email that cannot be added as a conflict, not recorded", () => {
    const p = planTemplateMembers({
      ...base,
      template: ["a@example.com", "b@example.com"],
      canAdd: (e) => e !== "b@example.com",
    });
    expect(p.add).toEqual(["a@example.com"]);
    expect(p.cannotAdd).toEqual(["b@example.com"]);
    expect(p.nextApplied).toEqual(["a@example.com"]);
  });

  it("does not touch a hand-added member that is also in the template", () => {
    const p = planTemplateMembers({
      ...base,
      template: ["a@example.com"],
      agent: ["a@example.com"],
    });
    expect(p.add).toEqual([]);
    expect(p.nextApplied).toEqual([]);
  });
});

describe("sameMemberList", () => {
  it("compares in order", () => {
    expect(sameMemberList(["a"], ["a"])).toBe(true);
    expect(sameMemberList(["a", "b"], ["b", "a"])).toBe(false);
    expect(sameMemberList([], ["a"])).toBe(false);
  });
});
