/**
 * Test-run environment, loaded by bunfig.toml's `preload` before any test file.
 *
 * Forces NODE_ENV=test and points the specialty lookup at the minimal fixture
 * specialty under runtime/fixtures/, so the suite needs no product specialty
 * and no product workspace templates. Values already set in the environment
 * win, so a developer can still aim a run at a real specialties directory.
 *
 * Ambient ANTHROPIC_* and AGENT_* variables (e.g. from an agent's own shell)
 * are cleared so they cannot leak into config-driven unit tests.
 */

import { join } from "node:path";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("ANTHROPIC_") || key.startsWith("AGENT_")) {
    delete process.env[key];
  }
}

process.env.NODE_ENV = "test";
process.env.SHIPWRIGHT_SPECIALTIES_DIR ||= join(
  import.meta.dir,
  "..",
  "runtime",
  "fixtures",
  "specialties",
);
process.env.SHIPWRIGHT_DEFAULT_AGENT_TYPE ||= "fixture";
// The runtime token policy defaults to `enforce`. Most suites exercise other
// behaviour through routes the runtime allow table does not list, so the test
// run pins the unlisted-route mode to `log`; the policy's own tests set the
// mode explicitly (or delete this variable) to cover `enforce`.
process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE ||= "log";
