/**
 * admin/src/agent-template-secrets.ts
 * Template items that need a secret. A `credentialRoute` item with
 * `credentialSource: secret:NAME`, or an `mcpServer` item with
 * `secretHeaders`, says with `secretScope` where the value comes from:
 *
 * - `shared`: the account secret of that name. The template write attaches it
 *   to the template (secret-store.ts), so following agents receive it, and the
 *   reconcile records the owner's approval of the destination on the agent row
 *   (secret-references.ts). An agent's own secret of the name overrides it.
 * - `agent`: each agent supplies its own secret. No account value is ever sent
 *   for it, and an agent without one is incomplete.
 *
 * A template holds names only, never a value. Pure: no DB, no crypto.
 */

import { SECRET_SOURCE_PREFIX } from "./secret-references.ts";
import type { EffectiveSecret } from "./secret-store.ts";

/** Where a template item's secret comes from. */
export const TEMPLATE_SECRET_SCOPES: readonly string[] = ["shared", "agent"];
export type TemplateSecretScope = "shared" | "agent";

export function isTemplateSecretScope(v: unknown): v is TemplateSecretScope {
  return v === "shared" || v === "agent";
}

/** One secret name a template item references. */
export interface TemplateSecretRef {
  name: string;
  scope: TemplateSecretScope;
}

/** A secret an agent needs for one template item. */
export interface TemplateSecretRequirement extends TemplateSecretRef {
  kind: "credentialRoute" | "mcpServer";
  /** The item's key: the route or server name. */
  key: string;
}

/** Where a requirement stands for one agent. Names only. */
export interface TemplateSecretStatus extends TemplateSecretRequirement {
  /** `agent`: its own secret is used. `shared`: the account's. */
  status: "agent" | "shared" | "missing";
  /** Set when the agent's own secret replaces the shared one. */
  overridesShared?: boolean;
}

export interface TemplateSecretSummary {
  secrets: TemplateSecretStatus[];
  /** True when any required secret is missing. */
  incomplete: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The names a template item's payload references; empty for any other item. */
export function templateSecretRefs(
  kind: string,
  payload: unknown,
): TemplateSecretRef[] {
  if (!isRecord(payload) || !isTemplateSecretScope(payload.secretScope)) {
    return [];
  }
  const scope = payload.secretScope;
  const names: unknown[] = [];
  if (kind === "credentialRoute") {
    const source = payload.credentialSource;
    if (typeof source === "string" && source.startsWith(SECRET_SOURCE_PREFIX)) {
      names.push(source.slice(SECRET_SOURCE_PREFIX.length));
    }
  } else if (kind === "mcpServer" && isRecord(payload.secretHeaders)) {
    for (const ref of Object.values(payload.secretHeaders)) {
      if (isRecord(ref)) names.push(ref.secret);
    }
  }
  return [...new Set(names.filter((n): n is string => typeof n === "string"))]
    .sort()
    .map((name) => ({ name, scope }));
}

/** Each requirement against the agent's effective secrets, in given order. */
export function summarizeTemplateSecrets(
  requirements: readonly TemplateSecretRequirement[],
  effective: readonly EffectiveSecret[],
): TemplateSecretSummary {
  const byName = new Map(effective.map((e) => [e.name, e]));
  const secrets = requirements.map((r): TemplateSecretStatus => {
    const found = byName.get(r.name);
    if (found?.source === "agent") {
      return {
        ...r,
        status: "agent",
        ...(r.scope === "shared" && found.overrides
          ? { overridesShared: true }
          : {}),
      };
    }
    return {
      ...r,
      status: found && r.scope === "shared" ? "shared" : "missing",
    };
  });
  return { secrets, incomplete: secrets.some((s) => s.status === "missing") };
}
