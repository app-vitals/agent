/**
 * admin/src/agent-template-coverage.unit.test.ts
 * CFGUX-8.2: guard test. The manifest must classify exactly the columns and
 * child relations of the `Agent` model in the Prisma schema.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_TEMPLATE_COVERAGE,
  type TemplateCoverageEntry,
} from "./agent-template-coverage.ts";
import { getTemplateField } from "./agent-template-fields.ts";
import { AGENT_TEMPLATE_ITEM_KINDS } from "./agent-template-items.ts";

interface SchemaField {
  name: string;
  kind: "column" | "relation";
}

const schemaDir = join(import.meta.dir, "../prisma/schema");
const schema = readdirSync(schemaDir)
  .filter((f) => f.endsWith(".prisma"))
  .sort()
  .map((f) => readFileSync(join(schemaDir, f), "utf-8"))
  .join("\n");

/** The fields of the `Agent` model: a field whose type is a model is a relation. */
function readAgentFields(source: string): SchemaField[] {
  const models = new Set(
    [...source.matchAll(/^model\s+(\w+)\s*\{/gm)].map((m) => m[1] as string),
  );
  const block = /^model Agent \{([\s\S]*?)^\}/m.exec(source)?.[1] ?? "";
  const fields: SchemaField[] = [];
  for (const raw of block.split("\n")) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    const m = /^(\w+)\s+(\w+)(\[\])?(\?)?/.exec(line);
    if (!m || line.startsWith("@@")) continue;
    fields.push({
      name: m[1] as string,
      kind: models.has(m[2] as string) ? "relation" : "column",
    });
  }
  return fields;
}

/** The guard: every problem found, as readable lines (empty when clean). */
function coverageProblems(
  fields: SchemaField[],
  manifest: readonly TemplateCoverageEntry[],
): string[] {
  const problems: string[] = [];
  const entries = new Map(manifest.map((e) => [e.name, e]));
  for (const f of fields) {
    const e = entries.get(f.name);
    if (!e) problems.push(`Agent.${f.name} (${f.kind}) is not in the manifest`);
    else if (e.kind !== f.kind)
      problems.push(`Agent.${f.name} is a ${f.kind}, manifest says ${e.kind}`);
  }
  const names = new Set(fields.map((f) => f.name));
  const seen = new Set<string>();
  for (const e of manifest) {
    if (!names.has(e.name))
      problems.push(`manifest names ${e.name}, which is not on Agent`);
    if (seen.has(e.name)) problems.push(`manifest lists ${e.name} twice`);
    seen.add(e.name);
    if (e.status === "excluded" && !e.reason?.trim())
      problems.push(`excluded ${e.name} has no reason`);
    if (e.status === "template") {
      const field = e.registryField ? getTemplateField(e.registryField) : null;
      const kind = e.itemKind
        ? (AGENT_TEMPLATE_ITEM_KINDS as readonly string[]).includes(e.itemKind)
        : false;
      if (!field && !kind)
        problems.push(`template ${e.name} has no registry field or item kind`);
    }
  }
  return problems;
}

const fields = readAgentFields(schema);

describe("agent template coverage manifest", () => {
  it("reads the Agent model", () => {
    expect(fields.length).toBeGreaterThan(30);
    expect(fields).toContainEqual({ name: "envVars", kind: "relation" });
    expect(fields).toContainEqual({ name: "services", kind: "column" });
  });

  it("classifies every Agent column and relation, and nothing else", () => {
    expect(coverageProblems(fields, AGENT_TEMPLATE_COVERAGE)).toEqual([]);
  });

  it("fails on a new column or relation with no entry", () => {
    const more = [
      ...fields,
      { name: "newColumn", kind: "column" as const },
      { name: "newChildren", kind: "relation" as const },
    ];
    expect(coverageProblems(more, AGENT_TEMPLATE_COVERAGE)).toEqual([
      "Agent.newColumn (column) is not in the manifest",
      "Agent.newChildren (relation) is not in the manifest",
    ]);
  });

  it("fails on an entry whose field no longer exists", () => {
    const fewer = fields.filter((f) => f.name !== "services");
    expect(coverageProblems(fewer, AGENT_TEMPLATE_COVERAGE)).toEqual([
      "manifest names services, which is not on Agent",
    ]);
  });

  it("fails on an excluded entry with no or blank reason", () => {
    const blank = AGENT_TEMPLATE_COVERAGE.map((e) =>
      e.name === "name" ? { ...e, reason: "  " } : e,
    );
    const missing = AGENT_TEMPLATE_COVERAGE.map((e) =>
      e.name === "name" ? { ...e, reason: undefined } : e,
    );
    expect(coverageProblems(fields, blank)).toEqual([
      "excluded name has no reason",
    ]);
    expect(coverageProblems(fields, missing)).toEqual([
      "excluded name has no reason",
    ]);
  });

  it("fails on a template entry with no registry field or item kind", () => {
    const broken = AGENT_TEMPLATE_COVERAGE.map((e) =>
      e.name === "reviewOnRequest"
        ? { ...e, registryField: "noSuchField" }
        : e.name === "envVars"
          ? { ...e, itemKind: undefined }
          : e,
    );
    expect(coverageProblems(fields, broken)).toEqual([
      "template envVars has no registry field or item kind",
      "template reviewOnRequest has no registry field or item kind",
    ]);
  });

  it("fails on a kind mismatch", () => {
    const wrong = AGENT_TEMPLATE_COVERAGE.map((e) =>
      e.name === "services" ? { ...e, kind: "relation" as const } : e,
    );
    expect(coverageProblems(fields, wrong)).toEqual([
      "Agent.services is a column, manifest says relation",
    ]);
  });

  it("fails on a duplicate entry", () => {
    const dup = [...AGENT_TEMPLATE_COVERAGE, AGENT_TEMPLATE_COVERAGE[0]];
    expect(coverageProblems(fields, dup as TemplateCoverageEntry[])).toEqual([
      "manifest lists id twice",
    ]);
  });

  it("gives every excluded entry a non-empty reason", () => {
    for (const e of AGENT_TEMPLATE_COVERAGE) {
      if (e.status === "excluded") expect(e.reason?.trim()).toBeTruthy();
    }
  });
});
