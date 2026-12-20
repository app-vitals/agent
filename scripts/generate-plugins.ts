/**
 * scripts/generate-plugins.ts
 *
 * Regenerates every plugin output directory from plugin-src/ using the
 * manifest at plugin-src/plugin-gen.json (`bun run generate:plugins`).
 * Edit plugin-src/, never the generated plugins/<name>/ markdown.
 */

import { runCli } from "../lib/plugin-gen/cli.ts";

process.exit(
  runCli(["generate"], {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  }),
);
