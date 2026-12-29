/**
 * admin/src/agent-source-label.ts
 * One function turns a row's stored source and the winning layer of its
 * (kind, key) in the agent's merged template into the label the agent page
 * shows: Default, Template or Agent. Pure; stored data is unchanged.
 */

import type { TemplateLayer } from "./agent-template-merge.ts";

export const SOURCE_LABEL_BUILT_IN: string = "Default";
export const SOURCE_LABEL_TEMPLATE: string = "Template";
export const SOURCE_LABEL_CUSTOM: string = "Agent";

export type SourceLabel =
  | typeof SOURCE_LABEL_BUILT_IN
  | typeof SOURCE_LABEL_TEMPLATE
  | typeof SOURCE_LABEL_CUSTOM;

/**
 * The stable `data-*-source` attribute value of a label: the stored source
 * names, so a wording change does not break selectors.
 */
export function sourceDataValue(label: SourceLabel): string {
  if (label === SOURCE_LABEL_BUILT_IN) return "built-in";
  return label === SOURCE_LABEL_CUSTOM ? "custom" : "template";
}

/** The badge of a field whose source is already known by its data value. */
export function sourceValueBadge(
  attribute: string,
  source: "built-in" | "template" | "custom",
): string {
  const label = {
    "built-in": SOURCE_LABEL_BUILT_IN,
    template: SOURCE_LABEL_TEMPLATE,
    custom: SOURCE_LABEL_CUSTOM,
  }[source];
  const cls = source === "custom" ? "badge-custom" : "badge-template";
  return ` <span class="badge ${cls}" ${attribute}="${source}">${label}</span>`;
}

/** Winning layer of a (kind, key) in the merged template, if any. */
export type TemplateLayerLookup = (
  kind: string,
  key: string,
) => TemplateLayer | undefined;

export interface SourceLabelInput {
  /** Stored row source: "template" or "custom"; anything else has no label. */
  source: string | null | undefined;
  /** System crons are always Default. */
  system?: boolean;
  /** Winning layer for the row's kind and key; undefined when unresolved. */
  layer?: TemplateLayer;
}

export function sourceLabel(input: SourceLabelInput): SourceLabel | undefined {
  if (input.system) return SOURCE_LABEL_BUILT_IN;
  if (input.source === "custom") return SOURCE_LABEL_CUSTOM;
  if (input.source !== "template") return undefined;
  return input.layer === "specialty-default"
    ? SOURCE_LABEL_BUILT_IN
    : SOURCE_LABEL_TEMPLATE;
}
