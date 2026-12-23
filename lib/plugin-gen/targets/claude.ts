/**
 * lib/plugin-gen/targets/claude.ts
 *
 * The Claude Code target. Same shape as any other target: token values, an
 * identity path mapper (the neutral source layout is already the Claude Code
 * plugin layout) and fragments in `fragments/claude/`.
 */

import type { PluginTarget } from "../engine.ts";

const claude: PluginTarget = {
  name: "claude",
  tokens: {
    pluginRoot: `\${CLAUDE_PLUGIN_ROOT}`,
    configDir: ".claude/shipwright",
    command: (plugin, name) => `/${plugin}:${name}`,
    contextFile: "CLAUDE.md",
    product: "Claude Code",
    args: "$ARGUMENTS",
  },
  mapPath: (relPath) => relPath,
  fragmentDir: "fragments/claude",
};

export default claude;
