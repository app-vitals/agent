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
