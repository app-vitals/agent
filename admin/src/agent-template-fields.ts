/**
 * admin/src/agent-template-fields.ts
 * CFGUX-8.1: the one registry of agent fields a template `setting` item may
 * carry, and the pure three-way classification Sync and the preview use.
 *
 * Each field has a key, a value type, a validator, how to read the field from
 * an agent and how to build the agent update that writes it. The template item
 * validation, TEMPLATE_SETTING_KEYS and creation seeding all derive from it.
 */

import { githubLoginListError } from "@app-vitals/agent-lib/github-login";
import { validateServices } from "@app-vitals/agent-lib/services-validator";
import {
  type PolicyBooleanKey,
  type PolicyIntegerKey,
  policyBooleanError,
  policyIntegerError,
} from "./agent-policy-validators.ts";
import { isModelSignInMethod } from "./model-sign-in.ts";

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

/** A boolean policy field: validated by the same function the agent update API uses. */
function policyBooleanField<K extends PolicyBooleanKey>(
  key: K,
  unsetDefault: boolean,
): TemplateField & { key: K } {
  return {
    ...booleanField(key, unsetDefault),
    parse: (v) => (policyBooleanError(key, v) === undefined ? v : undefined),
  };
}

/** An integer policy field: validated by the same function the agent update API uses. */
function policyIntegerField<K extends PolicyIntegerKey>(
  key: K,
  unsetDefault: number,
): TemplateField & { key: K } {
  return {
    key,
    type: "integer",
    parse: (v) => (policyIntegerError(key, v) === undefined ? v : undefined),
    read: (agent) => {
      const v = agent[key];
      return typeof v === "number" ? v : unsetDefault;
    },
    toUpdate: (v) => ({ [key]: v }),
  };
}

/**
 * CFGUX-8.5: the agent image (an AccountImage id). The template save checks the
 * image belongs to the template's account; Sync applies it through the agent
 * image service, so the workload update and its warning match the image API.
 */
function imageIdField(): TemplateField & { key: "imageId" } {
  return {
    key: "imageId",
    type: "text",
    parse: (v) =>
      typeof v === "string" && v !== "" && v === v.trim() ? v : undefined,
    // An agent on the platform default has no image: null never equals a template id.
    read: (agent) => {
      const v = agent.imageId;
      return typeof v === "string" ? v : null;
    },
    toUpdate: (v) => ({ imageId: v }),
  };
}

/**
 * CFGUX-8.6: the agent's services as the compose-style text the agent API
 * accepts. The template save checks the text parses and every image is on the
 * account allowlist; applying (creation and Sync) runs the same parse,
 * allowlist and digest-pinning pipeline as the agent API, so what is compared
 * with and written to the agent is the pinned services map, not the text.
 */
function servicesField(): TemplateField & { key: "services" } {
  return {
    key: "services",
    type: "text",
    parse: (v) =>
      typeof v === "string" && v.trim() !== "" && validateServices(v).ok
        ? v
        : undefined,
    // An agent with no services has null: it never equals a pinned template map.
    read: (agent) => {
      const v = agent.services;
      return v !== null && typeof v === "object" && !Array.isArray(v)
        ? v
        : null;
    },
    toUpdate: (v) => ({ services: v }),
  };
}

/**
 * The model sign-in method. A template carries the method only, never a value
 * or a secret. Writing it drops the secret chosen for the previous method.
 */
function modelSignInField(): TemplateField & { key: "modelSignIn" } {
  return {
    key: "modelSignIn",
    type: "text",
    parse: (v) => (isModelSignInMethod(v) ? v : undefined),
    read: (agent) => {
      const v = agent.modelSignIn;
      return typeof v === "string" ? v : null;
    },
    toUpdate: (v) => ({ modelSignIn: v, modelSignInSecret: null }),
  };
}

/** The author allowlist columns a template may carry (CFGUX-10.1). */
export type AllowlistKey = "reviewAuthorAllowlist" | "patchAuthorAllowlist";

/**
 * CFGUX-10.1: an author allowlist, one list value for the three-way compare.
 * Validated by the shared GitHub login list rule the agent API uses. An empty
 * list is not a template value (remove the item instead); duplicates collapse.
 */
function allowlistField<K extends AllowlistKey>(
  key: K,
): TemplateField & { key: K } {
  return {
    key,
    type: "list",
    parse: (v) =>
      Array.isArray(v) &&
      v.length > 0 &&
      githubLoginListError(key, v) === undefined
        ? [...new Set(v as string[])]
        : undefined,
    read: (agent) => {
      const v = agent[key];
      return Array.isArray(v) ? v : [];
    },
    toUpdate: (v) => ({ [key]: v }),
  };
}

export const TEMPLATE_FIELDS = [
  booleanField("restrictSlackToMembers", true),
  booleanField("reviewOnRequest", true),
  // CFGUX-8.3: the agent policy fields; defaults match the column defaults.
  policyBooleanField("autoPostReviews", true),
  policyBooleanField("allowSelfReview", false),
  policyBooleanField("cleanupMergedWorktrees", true),
  policyIntegerField("minConfidence", 75),
  policyIntegerField("maxFindings", 5),
  policyIntegerField("cleanupAfterDays", 14),
  policyIntegerField("reviewRetentionDays", 30),
  imageIdField(),
  servicesField(),
  modelSignInField(),
  allowlistField("reviewAuthorAllowlist"),
  allowlistField("patchAuthorAllowlist"),
] as const satisfies readonly TemplateField[];

const FIELDS_BY_KEY: ReadonlyMap<string, TemplateField> = new Map(
  TEMPLATE_FIELDS.map((f) => [f.key, f]),
);

export function getTemplateField(key: string): TemplateField | undefined {
  return FIELDS_BY_KEY.get(key);
}

/**
 * The value a new agent has for `key` when no template sets it (the column
 * default), as the editor and the source labels show it. `read` counts an
 * unset Slack restriction as on, but the column starts off.
 */
export function templateFieldDefault(key: string): TemplateFieldValue {
  return key === "restrictSlackToMembers"
    ? false
    : getTemplateField(key)?.read({});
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
