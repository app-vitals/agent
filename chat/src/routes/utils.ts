/**
 * chat/src/routes/utils.ts
 * Shared helpers for route handlers.
 */

import { BadRequestError, ForbiddenError } from "../errors.ts";
import { MESSAGE_ORIGINS } from "../message-service.ts";

/** Admin-only authorship fields on a message create. */
export const MESSAGE_AUTHOR_FIELDS: readonly string[] = [
  "authorEmail",
  "authorName",
  "origin",
];

/** Admin-only, create-time-only creator fields on a thread. */
export const THREAD_CREATOR_FIELDS: readonly string[] = [
  "createdByEmail",
  "origin",
];

/**
 * Read admin-only authorship fields (author, creator, origin) from a request
 * body. Only an admin token may set them: an agent token can write messages
 * in its own threads, so letting it set an author would let it speak as a
 * person. An agent token sending any of `fields` is refused with 403 before
 * anything is written. Values must be strings, and `origin` one of
 * MESSAGE_ORIGINS (400 otherwise). Absent fields are omitted.
 */
export function readAuthorship(
  body: Record<string, unknown>,
  fields: readonly string[],
  callerAgentId: string | null,
): Record<string, string> {
  const present = fields.filter((k) => body[k] !== undefined);
  if (present.length === 0) return {};
  if (callerAgentId !== null) {
    throw new ForbiddenError(`${present.join(", ")} is admin-only`);
  }
  const out: Record<string, string> = {};
  for (const k of present) {
    const v = body[k];
    if (typeof v !== "string")
      throw new BadRequestError(`${k} must be a string`);
    out[k] = v;
  }
  if (out.origin !== undefined && !MESSAGE_ORIGINS.includes(out.origin)) {
    throw new BadRequestError(
      `origin must be one of ${MESSAGE_ORIGINS.join(", ")}`,
    );
  }
  return out;
}

/**
 * Parse a query parameter as a non-negative integer.
 * Returns defaultValue when the param is absent, non-numeric, or negative.
 */
export function parseIntParam(
  value: string | undefined,
  defaultValue: number,
): number {
  if (value === undefined) return defaultValue;
  const n = Number.parseInt(value, 10);
  return Number.isNaN(n) || n < 0 ? defaultValue : n;
}

/**
 * Strip the raw `attachmentBytes` bytea column from a message before it is
 * serialized as JSON. The bytes are served only by GET /:id/attachment;
 * JSON.stringify would expand a Uint8Array to `{"0":12,"1":34,...}` at
 * ~10-14 characters per byte, turning a few MB of retained audio into tens
 * of MB per list response. Applies to every message-shaped response.
 */
export function toApiMessage<T extends object>(
  message: T,
): Omit<T, "attachmentBytes"> {
  const { attachmentBytes: _bytes, ...rest } = message as T & {
    attachmentBytes?: unknown;
  };
  return rest;
}
