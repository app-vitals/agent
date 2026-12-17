/**
 * admin/src/agent-template-fields.ts
 * CFGUX-8.1: the one registry of agent fields a template `setting` item may
 * carry, and the pure three-way classification Sync and the preview use.
 *
 * Each field has a key, a value type, a validator, how to read the field from
 * an agent and how to build the agent update that writes it. The template item
 * validation, TEMPLATE_SETTING_KEYS and creation seeding all derive from it.
 */

export type TemplateFieldType =
  | "boolean"
  | "integer"
  | "text"
  | "list"
  | "structured";

export type TemplateFieldValue = unknown;

export interface TemplateField {
  key: string;
  type: TemplateFieldType;
  /** The valid value, or undefined when `value` is not valid for the field. */
  parse(value: unknown): TemplateFieldValue | undefined;
  /** The field's current value on an agent row (undefined when unset). */
  read(agent: Record<string, unknown>): TemplateFieldValue | undefined;
  /** The agent update that writes `value`. */
  toUpdate(value: TemplateFieldValue): Record<string, unknown>;
}

function booleanField<K extends string>(
  key: K,
  unsetDefault: boolean,
): TemplateField & { key: K } {
  return {
    key,
    type: "boolean",
    parse: (v) => (typeof v === "boolean" ? v : undefined),
    // An unset column counts as its default, as before.
    read: (agent) => {
      const v = agent[key];
      return typeof v === "boolean" ? v : unsetDefault;
    },
    toUpdate: (v) => ({ [key]: v }),
  };
}

// biome-ignore lint/plugin: literal type kept on purpose: TemplateSettingKey derives from it (typeof).
export const TEMPLATE_FIELDS = [
  booleanField("restrictSlackToMembers", true),
  booleanField("reviewOnRequest", true),
] as const satisfies readonly TemplateField[];

const FIELDS_BY_KEY: ReadonlyMap<string, TemplateField> = new Map(
  TEMPLATE_FIELDS.map((f) => [f.key, f]),
);

export function getTemplateField(key: string): TemplateField | undefined {
  return FIELDS_BY_KEY.get(key);
}

/** Structural equality for JSON-shaped values (key order ignored). */
export function templateValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => templateValuesEqual(v, b[i]))
    );
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  return (
    ak.length === bk.length &&
    ak.every(
      (k) =>
        k in b &&
        templateValuesEqual(
          (a as Record<string, unknown>)[k],
          (b as Record<string, unknown>)[k],
        ),
    )
  );
}

/** What Sync does with one field. */
export type TemplateFieldAction = "apply" | "leave" | "adopt" | "unchanged";

export interface TemplateFieldClassification {
  key: string;
  action: TemplateFieldAction;
  agentValue: TemplateFieldValue;
  templateValue: TemplateFieldValue;
}

/**
 * Classify one field from the template value, the agent value and the value
 * last applied (`recorded`, undefined when the key has no record).
 * - unchanged: no template value, or nothing to do (agent and record already
 *   equal the template).
 * - adopt: the agent already equals the template but the record does not say
 *   so; record it, change nothing on the agent.
 * - apply: the agent still holds the recorded value and the template differs.
 * - leave: the agent differs from the record (or there is no record), so it was
 *   changed on the agent; never overwritten.
 */
export function classifyTemplateField(
  template: unknown,
  agent: unknown,
  recorded: unknown,
): TemplateFieldAction {
  if (template === undefined) return "unchanged";
  if (templateValuesEqual(agent, template)) {
    return templateValuesEqual(recorded, template) ? "unchanged" : "adopt";
  }
  if (recorded !== undefined && templateValuesEqual(agent, recorded)) {
    return "apply";
  }
  return "leave";
}

/**
 * Classify every registry field the template sets against an agent row and its
 * applied record. Fields the template does not set are omitted.
 */
export function classifyTemplateSettings(
  agent: Record<string, unknown>,
  wanted: Readonly<Record<string, unknown>>,
  applied: unknown,
): TemplateFieldClassification[] {
  const record =
    applied && typeof applied === "object" && !Array.isArray(applied)
      ? (applied as Record<string, unknown>)
      : {};
  const out: TemplateFieldClassification[] = [];
  for (const field of TEMPLATE_FIELDS) {
    const templateValue = wanted[field.key];
    if (templateValue === undefined) continue;
    const agentValue = field.read(agent);
    out.push({
      key: field.key,
      action: classifyTemplateField(
        templateValue,
        agentValue,
        record[field.key],
      ),
      agentValue,
      templateValue,
    });
  }
  return out;
}
