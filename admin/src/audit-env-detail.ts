/**
 * admin/src/audit-env-detail.ts
 * Audit detail for agent env writes: which key NAMES were created, updated or
 * deleted and which secret flags flipped. Values never enter this module's
 * output; callers pass values only so their key set is known.
 */

import { isCredentialLikeKey } from "./agent-envs.ts";
import type { AuditDetail } from "./audit-detail.ts";

/** An agent's env before a write, as returned by `getByAgentId`. */
export interface EnvSnapshot {
  env: Record<string, unknown>;
  secretKeys: readonly string[];
}

export interface EnvWriteInput {
  /** Keys being written (bulk replace and patch share this shape). */
  keys: readonly string[];
  /** Explicit secret set, when the caller supplied one. */
  secretKeys?: ReadonlySet<string>;
  /** True for a bulk replace, where omitted keys are deleted. */
  replaceAll?: boolean;
}

/** Secret flag a write leaves on `key`, mirroring AgentEnvService.upsert/patch. */
function flagAfter(
  key: string,
  before: boolean | undefined,
  secretKeys: ReadonlySet<string> | undefined,
): boolean {
  if (secretKeys) return secretKeys.has(key);
  return before ?? isCredentialLikeKey(key);
}

export function describeEnvWrite(
  before: EnvSnapshot | null,
  write: EnvWriteInput,
): AuditDetail {
  const existing = new Set(Object.keys(before?.env ?? {}));
  const wasSecret = new Set(before?.secretKeys ?? []);
  const created: string[] = [];
  const updated: string[] = [];
  const secretOn: string[] = [];
  const secretOff: string[] = [];

  for (const key of write.keys) {
    const had = existing.has(key);
    (had ? updated : created).push(key);
    const prev = had ? wasSecret.has(key) : undefined;
    const next = flagAfter(key, prev, write.secretKeys);
    if (next === (prev ?? false)) continue;
    (next ? secretOn : secretOff).push(key);
  }
  const written = new Set(write.keys);
  const deleted = write.replaceAll
    ? [...existing].filter((k) => !written.has(k))
    : [];

  const detail: AuditDetail = {
    envKeys: [...new Set([...write.keys, ...deleted])],
  };
  if (created.length) detail.envCreated = created;
  if (updated.length) detail.envUpdated = updated;
  if (deleted.length) detail.envDeleted = deleted;
  if (secretOn.length) detail.envSecretOn = secretOn;
  if (secretOff.length) detail.envSecretOff = secretOff;
  return detail;
}

/** Detail for deleting one key; empty `envDeleted` when the key did not exist. */
export function describeEnvDelete(
  before: EnvSnapshot | null,
  key: string,
): AuditDetail {
  const existed = key in (before?.env ?? {});
  return { envKeys: [key], ...(existed ? { envDeleted: [key] } : {}) };
}

export interface EnvSnapshotSource {
  getByAgentId(agentId: string): Promise<EnvSnapshot | null>;
}

/** Pre-write snapshot; auditing must never fail the write, so errors give null. */
export async function snapshotEnv(
  svc: EnvSnapshotSource,
  agentId: string,
): Promise<EnvSnapshot | null> {
  try {
    return await svc.getByAgentId(agentId);
  } catch {
    return null;
  }
}
