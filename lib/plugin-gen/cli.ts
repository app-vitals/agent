/**
 * lib/plugin-gen/cli.ts
 *
 * Command-line entry for the plugin generator (`bun run plugin-gen`):
 *
 *   bun run plugin-gen generate [--manifest <path>] [--root <dir>]
 *   bun run plugin-gen check    [--manifest <path>] [--root <dir>]
 *
 * Exit codes: 0 ok; 1 check failure or generator error; 2 usage error.
 */

import { parseFlags } from "../cli-flags.ts";
import { PluginGenError } from "./engine.ts";
import { check, generate } from "./generate.ts";
import "./index.ts";

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

const USAGE =
  "usage: plugin-gen <generate|check> [--manifest <path>] [--root <dir>]";

/** Runs one CLI invocation and returns its exit code. */
export function runCli(argv: readonly string[], io: CliIo): number {
  const [command, ...rest] = argv;
  if (command !== "generate" && command !== "check") {
    io.err(USAGE);
    return 2;
  }
  const flags = parseFlags(rest, ["--manifest", "--root"]);
  const options = { root: flags["--root"], manifest: flags["--manifest"] };
  try {
    if (command === "generate") {
      const result = generate(options);
      for (const w of result.warnings ?? []) io.err(`warning: ${w}`);
      for (const path of result.written) io.out(`wrote ${path}`);
      for (const path of result.removed) io.out(`removed ${path}`);
      return 0;
    }
    const result = check(options);
    for (const w of result.warnings ?? []) io.err(`warning: ${w}`);
    for (const problem of [...result.problems, ...(result.forbidden ?? [])]) {
      io.err(problem.message);
    }
    if (!result.ok) return 1;
    io.out("plugin-gen: generated files are up to date");
    return 0;
  } catch (err) {
    if (!(err instanceof PluginGenError)) throw err;
    io.err(err.message);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(
    runCli(process.argv.slice(2), {
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    }),
  );
}
