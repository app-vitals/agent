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
      `failed to make process non-dumpable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (rc !== 0) {
    throw new Error(`prctl(PR_SET_DUMPABLE, 0) returned ${rc}`);
  }
}
