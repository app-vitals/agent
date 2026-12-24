/**
 * chat/src/cursor.ts
 * Opaque keyset cursors for the thread and message list endpoints.
 *
 * A cursor encodes the sort key of the last row returned: a timestamp (null for
 * a thread that has no lastActivityAt) plus the row id as a tie-breaker. It is
 * base64url JSON — clients must treat it as opaque.
 */

import { BadRequestError } from "./errors.ts";

export interface KeysetCursor {
  /** ISO timestamp of the sort key, or null (threads without lastActivityAt). */
  t: string | null;
  id: string;
}

export function encodeCursor(at: Date | null, id: string): string {
  const payload: KeysetCursor = { t: at ? at.toISOString() : null, id };
  return Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
}

export function decodeCursor(raw: string): { at: Date | null; id: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf-8"));
  } catch {
    throw new BadRequestError("invalid cursor");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new BadRequestError("invalid cursor");
  }
  const { t, id } = parsed as Partial<KeysetCursor>;
  if (typeof id !== "string" || id === "") {
    throw new BadRequestError("invalid cursor");
  }
  if (t === null) return { at: null, id };
  const at = typeof t === "string" ? new Date(t) : new Date(Number.NaN);
  if (Number.isNaN(at.getTime())) throw new BadRequestError("invalid cursor");
  return { at, id };
}
