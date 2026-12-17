/**
 * admin/src/agent-source-label.ts
 * One function turns a row's stored source and the winning layer of its
 * (kind, key) in the agent's merged template into the label the agent page
 * shows: Built-in, Template or Custom. Pure; stored data is unchanged.
 */

import type { TemplateLayer } from "./agent-template-merge.ts";

export const SOURCE_LABEL_BUILT_IN: string = "Built-in";
export const SOURCE_LABEL_TEMPLATE: string = "Template";
export const SOURCE_LABEL_CUSTOM: string = "Custom";

export type SourceLabel =
  | typeof SOURCE_LABEL_BUILT_IN
  | typeof SOURCE_LABEL_TEMPLATE
  | typeof SOURCE_LABEL_CUSTOM;

/** Winning layer of a (kind, key) in the merged template, if any. */
export type TemplateLayerLookup = (
  kind: string,
  key: string,
) => TemplateLayer | undefined;

export interface SourceLabelInput {
  /** Stored row source: "template" or "custom"; anything else has no label. */
  source: string | null | undefined;
  /** System crons are always Built-in. */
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
