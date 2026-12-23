import { describe, expect, it } from "bun:test";
import {
  SOURCE_LABEL_BUILT_IN,
  SOURCE_LABEL_CUSTOM,
  SOURCE_LABEL_TEMPLATE,
  sourceLabel,
} from "./agent-source-label.ts";

describe("sourceLabel", () => {
  it("labels the three strings", () => {
    expect([
      SOURCE_LABEL_BUILT_IN,
      SOURCE_LABEL_TEMPLATE,
      SOURCE_LABEL_CUSTOM,
    ]).toEqual(["Built-in", "Template", "Custom"]);
  });
  it("a template row won by the specialist default is Built-in", () => {
    expect(
      sourceLabel({ source: "template", layer: "specialty-default" }),
    ).toBe("Built-in");
  });
  it.each([
    "deployment",
    "deployment-specialty",
    "account",
    "account-specialty",
  ] as const)("a template row won by %s is Template", (layer) => {
    expect(sourceLabel({ source: "template", layer })).toBe("Template");
  });
  it("a template row with no resolved layer is Template", () => {
    expect(sourceLabel({ source: "template" })).toBe("Template");
  });
  it("a custom row is Custom whatever the layer", () => {
    expect(sourceLabel({ source: "custom", layer: "account" })).toBe("Custom");
    expect(sourceLabel({ source: "custom" })).toBe("Custom");
  });
  it("system crons are Built-in", () => {
    expect(sourceLabel({ source: undefined, system: true })).toBe("Built-in");
  });
  it("rows with no stored source have no label", () => {
    expect(sourceLabel({ source: undefined })).toBeUndefined();
  });
});
