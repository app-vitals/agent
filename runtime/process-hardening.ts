/**
 * Marks the current process non-dumpable (prctl PR_SET_DUMPABLE = 0).
 *
 * The runtime and agent server hold secrets and share a uid with the model's
 * `claude -p` process. A non-dumpable process makes /proc/<pid>/environ and
 * /proc/<pid>/fd root-owned, so same-uid children get EACCES. Side effect:
 * strace/gdb cannot attach.
 *
 * Call at the top of each entrypoint's body, before any config or secret is
 * read. On Linux, throws if the call fails so the process exits instead of
 * running exposed. On other platforms (macOS dev machines) prctl does not
 * exist, so this is a no-op.
 */

import { statSync } from "node:fs";
import { errorMessage } from "@app-vitals/agent-lib/error-message";

const PR_SET_DUMPABLE = 4;

export type PrctlFn = (option: number, arg2: number) => number;

function realPrctl(): PrctlFn {
  // Lazy require keeps bun:ffi out of non-Bun test environments.
  const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
  const lib = dlopen("libc.so.6", {
    prctl: {
      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
  });
  return (option, arg2) => lib.symbols.prctl(option, arg2, 0, 0, 0);
}

export function makeProcessNonDumpable(
  prctl?: PrctlFn,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "linux") return;
  let rc: number;
  try {
    rc = (prctl ?? realPrctl())(PR_SET_DUMPABLE, 0);
  } catch (err) {
    throw new Error(
      `failed to make process non-dumpable: ${errorMessage(err)}`,
    );
  }
  if (rc !== 0) {
    throw new Error(`prctl(PR_SET_DUMPABLE, 0) returned ${rc}`);
  }
}

export interface HardenBrokerOptions {
  platform?: NodeJS.Platform;
  prctl?: PrctlFn;
  /** Warning sink; defaults to console.warn (the child's stderr). */
  warn?: (message: string) => void;
}

/**
 * Hardens the credential broker child. Off Linux there is no prctl, so the
 * broker still runs and serves its routes (there is no direct-access path),
 * but its token is not protected from same-uid readers there: log that once.
 */
export function hardenBrokerProcess(options: HardenBrokerOptions = {}): void {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    (options.warn ?? ((m) => console.warn(m)))(
      `[credential-broker] warning: this host (${platform}) cannot harden the broker process; the broker token is not protected here`,
    );
    return;
  }
  makeProcessNonDumpable(options.prctl, platform);
}

export interface LockedDownCheckOptions {
  platform?: NodeJS.Platform;
  /** Our uid; defaults to process.getuid(). */
  uid?: number;
  stat?: (path: string) => { uid: number };
}

/**
 * True when `pid` is non-dumpable as seen from outside: its /proc/<pid>/environ
 * is not owned by our uid, so a same-uid sibling cannot read it. Off Linux
 * (no prctl) and as root (reads everything anyway) the check does not apply
 * and this returns true. A pid that cannot be inspected is reported as not
 * locked down.
 */
export function isProcessLockedDown(
  pid: number,
  options: LockedDownCheckOptions = {},
): boolean {
  if ((options.platform ?? process.platform) !== "linux") return true;
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined || uid === 0) return true;
  try {
    return (options.stat ?? statSync)(`/proc/${pid}/environ`).uid !== uid;
  } catch {
    return false;
  }
}
