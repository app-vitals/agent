/**
 * lib/plugin-gen/index.ts
 *
 * `@app-vitals/agent-lib/plugin-gen`: provider-neutral plugin generator.
 * Renders neutral markdown (closed tag set: plugin_root, cmd, config_dir,
 * include, context_file, product, args) for registered targets, and generates or checks outputs from a
 * manifest of {src, out, target} mappings.
 *
 * Every file in `targets/` default-exports a PluginTarget and is registered
 * here, so this entry (and the engine) never names a target. Adding a target
 * is adding a file.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { type PluginTarget, registerTarget } from "./engine.ts";

const targetsDir = join(import.meta.dir, "targets");
for (const file of readdirSync(targetsDir).sort()) {
  if (!file.endsWith(".ts") || file.includes(".test.")) continue;
  const mod: { default: PluginTarget } = await import(join(targetsDir, file));
  registerTarget(mod.default);
}

export {
  applyFrontmatter,
  type ForbiddenConfig,
  type FrontmatterContext,
  type FrontmatterEntry,
  FrontmatterError,
  type FrontmatterHook,
  getTarget,
  type LintContext,
  type LintHook,
  type LintIssue,
  listTargets,
  PluginGenError,
  type PluginTarget,
  type PluginTargetTokens,
  type RenderOptions,
  registerTarget,
  renderTemplate,
} from "./engine.ts";
export type { ForbiddenProblem } from "./forbidden.ts";
export {
  type CheckOptions,
  type CheckProblem,
  type CheckProblemKind,
  type CheckResult,
  check,
  DEFAULT_GENERATE_COMMAND,
  type GenerateOptions,
  type GenerateResult,
  generate,
} from "./generate.ts";
export {
  DEFAULT_MANIFEST_PATH,
  type PluginGenManifest,
  type PluginGenMapping,
  parseManifest,
} from "./manifest.ts";
