/**
 * agent/src/runtime/chat-reply-files.ts
 *
 * Resolves the files a chat reply names (via `[upload:<path>]` markers) into
 * attachable bytes. A file qualifies only when it is a regular file inside the
 * agent workspace (symlinks resolved) and within the chat service's size limit.
 * Anything else is skipped with a warning; the reply text is still posted.
 */

import { readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { errorMessage } from "@app-vitals/agent-lib/error-message";

/** Mirrors the chat service's attachment cap (chat/src/routes/messages.ts). */
const MAX_REPLY_FILE_BYTES = 10 * 1024 * 1024;

interface ReplyFile {
  filename: string;
  bytes: Uint8Array;
}

/** True when `target` is `root` itself or lies beneath it. Pure path check. */
export function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
  );
}

/**
 * Load one named file, or null (with a warning) when it is outside the
 * workspace, missing, not a regular file, or over the size limit.
 */
export async function loadReplyFile(
  workspaceDir: string,
  requested: string,
  maxBytes: number = MAX_REPLY_FILE_BYTES,
): Promise<ReplyFile | null> {
  try {
    const root = await realpath(workspaceDir);
    const real = await realpath(resolve(root, requested));
    if (!isInsideDir(root, real)) {
      console.warn(
        `[chat-poller] reply file outside workspace, skipped: ${requested}`,
      );
      return null;
    }
    const info = await stat(real);
    if (!info.isFile()) {
      console.warn(
        `[chat-poller] reply file is not a regular file, skipped: ${requested}`,
      );
      return null;
    }
    if (info.size > maxBytes) {
      console.warn(
        `[chat-poller] reply file over the ${maxBytes}-byte limit, skipped: ${requested}`,
      );
      return null;
    }
    return {
      filename: basename(real),
      bytes: new Uint8Array(await readFile(real)),
    };
  } catch (err) {
    console.warn(
      "[chat-poller]",
      `reply file unreadable, skipped: ${requested}:`,
      errorMessage(err),
    );
    return null;
  }
}
