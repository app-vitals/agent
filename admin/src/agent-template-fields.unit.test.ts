import { describe, expect, test } from "bun:test";
import {
  classifyTemplateField,
  classifyTemplateSettings,
  getTemplateField,
  TEMPLATE_FIELDS,
  templateValuesEqual,
} from "./agent-template-fields.ts";
import { TEMPLATE_SETTING_KEYS } from "./agent-template-items.ts";
import { normalizeTemplateItem } from "./agent-templates.ts";
import { UnprocessableEntityError } from "./errors.ts";

describe("registry validators", () => {
  test("boolean fields accept booleans only", () => {
    for (const key of ["restrictSlackToMembers", "reviewOnRequest"]) {
      const f = getTemplateField(key);
      expect(f?.type).toBe("boolean");
      expect(f?.parse(true)).toBe(true);
      expect(f?.parse(false)).toBe(false);
      expect(f?.parse("true")).toBeUndefined();
      expect(f?.parse(1)).toBeUndefined();
      expect(f?.parse(null)).toBeUndefined();
    }
  });
  test("read defaults an unset boolean to true; toUpdate writes the column", () => {
    const f = getTemplateField("reviewOnRequest");
    expect(f?.read({})).toBe(true);
    expect(f?.read({ reviewOnRequest: false })).toBe(false);
    expect(f?.toUpdate(false)).toEqual({ reviewOnRequest: false });
  });
  test("unknown key has no field; keys are unique", () => {
    expect(getTemplateField("nope")).toBeUndefined();
    const keys = TEMPLATE_FIELDS.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("imageId registry entry (CFGUX-8.5)", () => {
  const f = getTemplateField("imageId");
  test("is a text field that accepts a non-empty string only", () => {
    expect(f?.type).toBe("text");
    expect(f?.parse("img-1")).toBe("img-1");
    for (const bad of ["", "  ", " img-1 ", null, 1, true, {}]) {
      expect(f?.parse(bad)).toBeUndefined();
    }
  });
  test("reads an unset image as null and writes the imageId column", () => {
    expect(f?.read({})).toBeNull();
    expect(f?.read({ imageId: null })).toBeNull();
    expect(f?.read({ imageId: "img-1" })).toBe("img-1");
    expect(f?.toUpdate("img-2")).toEqual({ imageId: "img-2" });
  });
  test("classifies three ways like every other field", () => {
    const at = (agent: unknown, recorded: unknown) =>
      classifyTemplateSettings(
        { imageId: agent },
        { imageId: "new" },
        recorded === undefined ? null : { imageId: recorded },
      )[0]?.action;
    expect(at("old", "old")).toBe("apply");
    expect(at("changed", "old")).toBe("leave");
    expect(at(null, "old")).toBe("leave");
    expect(at("new", "old")).toBe("adopt");
    expect(at("new", "new")).toBe("unchanged");
    expect(at("old", undefined)).toBe("leave");
  });
});

describe("services registry entry (CFGUX-8.6)", () => {
  const f = getTemplateField("services");
  const text = "services:\n  db:\n    image: postgres:16\n";
  const pinned = { db: { image: "docker.io/library/postgres@sha256:abc" } };
  test("is a text field that accepts parseable compose text only", () => {
    expect(f?.type).toBe("text");
    expect(f?.parse(text)).toBe(text);
    for (const bad of ["", "  ", "services: [", "nothing: here", null, 1, {}]) {
      expect(f?.parse(bad)).toBeUndefined();
    }
  });
  test("reads the stored map (null when none) and writes the services column", () => {
    expect(f?.read({})).toBeNull();
    expect(f?.read({ services: null })).toBeNull();
    expect(f?.read({ services: pinned })).toEqual(pinned);
    expect(f?.toUpdate(pinned)).toEqual({ services: pinned });
  });
  test("classifies three ways on the pinned map", () => {
    const at = (agent: unknown, recorded: unknown) =>
      classifyTemplateSettings(
        { services: agent },
        { services: pinned },
        recorded === undefined ? null : { services: recorded },
      )[0]?.action;
    const old = { db: { image: "docker.io/library/postgres@sha256:old" } };
    expect(at(old, old)).toBe("apply");
    expect(at({ other: {} }, old)).toBe("leave");
    expect(at(null, old)).toBe("leave");
    expect(at(pinned, old)).toBe("adopt");
    expect(at(pinned, pinned)).toBe("unchanged");
    expect(at(old, undefined)).toBe("leave");
  });
});

describe("templateValuesEqual", () => {
  test("deep, key-order independent", () => {
    expect(templateValuesEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(
      true,
    );
    expect(templateValuesEqual([1, 2], [2, 1])).toBe(false);
    expect(templateValuesEqual(null, {})).toBe(false);
  });
});

describe("classifyTemplateField matrix (template, agent, recorded)", () => {
  test.each([
    // [template, agent, recorded, expected]
    [undefined, true, true, "unchanged"], // unset template field
    [undefined, false, undefined, "unchanged"],
    [false, true, true, "apply"], // agent still holds the record
    [false, false, false, "unchanged"],
    [false, false, undefined, "adopt"], // no record, agent equals template
    [false, false, true, "adopt"], // stale record, agent equals template
    [false, true, undefined, "leave"], // no record, differs
    [false, true, false, "leave"], // agent changed after last apply
    [true, false, false, "apply"],
    [true, false, true, "leave"],
    [true, true, true, "unchanged"],
  ] as const)("template=%p agent=%p recorded=%p -> %s", (t, a, r, want) => {
    expect(classifyTemplateField(t, a, r)).toBe(want);
  });
});

describe("classifyTemplateSettings", () => {
  test("omits unset fields, reads unset agent columns as default, tolerates a null record", () => {
    expect(classifyTemplateSettings({}, {}, null)).toEqual([]);
    expect(
      classifyTemplateSettings({}, { reviewOnRequest: true }, null),
    ).toEqual([
      {
        key: "reviewOnRequest",
        action: "adopt",
        agentValue: true,
        templateValue: true,
      },
    ]);
  });
  test("uses the per-key record", () => {
    const r = classifyTemplateSettings(
      { restrictSlackToMembers: true, reviewOnRequest: false },
      { restrictSlackToMembers: false, reviewOnRequest: true },
      { restrictSlackToMembers: true, reviewOnRequest: true },
    );
    expect(r.map((c) => [c.key, c.action])).toEqual([
      ["restrictSlackToMembers", "apply"],
      ["reviewOnRequest", "leave"],
    ]);
  });
});

describe("template setting item validation (422)", () => {
  const item = (key: string, value: unknown) => ({
    kind: "setting" as const,
    key,
    payload: { value },
  });
  test("accepts a valid boolean for each registry key and a provisioning key", () => {
    for (const key of ["restrictSlackToMembers", "reviewOnRequest"]) {
      expect(normalizeTemplateItem(item(key, false)).payload).toEqual({
        value: false,
      });
    }
    expect(
      normalizeTemplateItem(item("githubAppWorkflows", true)).payload,
    ).toEqual({ value: true });
  });
  test("rejects an invalid value with UnprocessableEntityError", () => {
    for (const [key, v] of [
      ["restrictSlackToMembers", "yes"],
      ["reviewOnRequest", 1],
      ["reviewOnRequest", null],
      ["githubAppWorkflows", "true"],
      ["githubAppActions", "true"],
    ] as const) {
      expect(() => normalizeTemplateItem(item(key, v))).toThrow(
        UnprocessableEntityError,
      );
    }
    expect(() =>
      normalizeTemplateItem({
        kind: "setting",
        key: "reviewOnRequest",
        payload: {},
      }),
    ).toThrow(UnprocessableEntityError);
  });
  test("TEMPLATE_SETTING_KEYS is derived from the registry", () => {
    expect([...TEMPLATE_SETTING_KEYS]).toEqual(
      TEMPLATE_FIELDS.map((f) => f.key),
    );
  });
});

describe("policy fields (CFGUX-8.3)", () => {
  const cases: [
    string,
    "boolean" | "integer",
    unknown,
    unknown[],
    unknown[],
  ][] = [
    ["autoPostReviews", "boolean", true, [false], ["true", 1, null]],
    ["allowSelfReview", "boolean", false, [true], ["false", 0]],
    ["cleanupMergedWorktrees", "boolean", true, [false], [undefined, "no"]],
    ["minConfidence", "integer", 75, [0, 100], [-1, 101, 1.5, "5"]],
    ["maxFindings", "integer", 5, [1, 50], [0, 2.5, Number.NaN]],
    ["cleanupAfterDays", "integer", 14, [0, 365], [-1, 0.5]],
    ["reviewRetentionDays", "integer", 30, [0, 3650], [3651, -1, 1.2]],
  ];

  for (const [key, type, dflt, good, bad] of cases) {
    test(`${key}: typed ${type}, validated, read with its default, written by key`, () => {
      const field = getTemplateField(key);
      expect(field?.type).toBe(type);
      for (const v of good) expect(field?.parse(v)).toBe(v);
      for (const v of bad) expect(field?.parse(v)).toBeUndefined();
      expect(field?.read({})).toBe(dflt);
      expect(field?.read({ [key]: good[0] })).toBe(good[0]);
      expect(field?.toUpdate(good[0])).toEqual({ [key]: good[0] });
    });
  }

  test("classifies the three ways for an integer field", () => {
    const wanted = { minConfidence: 90 };
    const agent = (v: number) => ({ minConfidence: v });
    const action = (v: number, rec?: number) =>
      classifyTemplateSettings(
        agent(v),
        wanted,
        rec === undefined ? null : { minConfidence: rec },
      )[0]?.action;
    expect(action(75, 75)).toBe("apply");
    expect(action(60, 75)).toBe("leave");
    expect(action(90)).toBe("adopt");
    expect(action(90, 90)).toBe("unchanged");
  });
});

describe("author allowlist fields (CFGUX-10.1)", () => {
  for (const key of ["reviewAuthorAllowlist", "patchAuthorAllowlist"]) {
    test(`${key}: a list field validated by the shared login rule`, () => {
      const f = getTemplateField(key);
      expect(f?.type).toBe("list");
      expect(f?.parse(["octocat", "app/bot", "dev-user_abc"])).toEqual([
        "octocat",
        "app/bot",
        "dev-user_abc",
      ]);
      // Duplicates collapse.
      expect(f?.parse(["a", "a", "b"])).toEqual(["a", "b"]);
      for (const bad of [
        [],
        ["-bad"],
        ["a--b"],
        ["ok", ""],
        ["x".repeat(40)],
        [1],
        "octocat",
        null,
        undefined,
      ]) {
        expect(f?.parse(bad)).toBeUndefined();
      }
    });
    test(`${key}: read defaults to empty and toUpdate writes the column`, () => {
      const f = getTemplateField(key);
      expect(f?.read({})).toEqual([]);
      expect(f?.read({ [key]: ["a"] })).toEqual(["a"]);
      expect(f?.toUpdate(["a"])).toEqual({ [key]: ["a"] });
    });
    test(`${key}: a template item with an invalid login is a 422`, () => {
      expect(() =>
        normalizeTemplateItem({
          kind: "setting",
          key,
          payload: { value: ["-bad"] },
        }),
      ).toThrow(UnprocessableEntityError);
    });
  }

  test("the whole list is one value in the three-way compare", () => {
    const at = (agent: string[], recorded?: string[]) =>
      classifyTemplateSettings(
        { reviewAuthorAllowlist: agent },
        { reviewAuthorAllowlist: ["a", "b"] },
        recorded === undefined ? null : { reviewAuthorAllowlist: recorded },
      )[0]?.action;
    expect(at(["a"], ["a"])).toBe("apply");
    expect(at(["a", "z"], ["a"])).toBe("leave");
    expect(at(["a"])).toBe("leave");
    expect(at(["a", "b"], ["a"])).toBe("adopt");
    expect(at(["a", "b"], ["a", "b"])).toBe("unchanged");
    // Order matters: it is the stored list.
    expect(at(["b", "a"], ["a"])).toBe("leave");
  });
});
