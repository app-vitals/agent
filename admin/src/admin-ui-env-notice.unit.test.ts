import { afterEach, describe, expect, test } from "bun:test";
import {
  buildChildEnv,
  resetChildEnvWarning,
} from "@app-vitals/agent-lib/child-env";
import { RECORD_ONLY_CREDENTIAL_NAMES } from "@app-vitals/agent-lib/credential-source";
import { allSecretEnvVars } from "@app-vitals/agent-lib/secret-env-vars";
import {
  renderEnvVisibilityNotice,
  unreadableEnvNames,
} from "./admin-ui-env-notice.ts";

/**
 * Names whose set value the runtime's child env filter does not hand on, found
 * by running the filter itself over a probe env.
 */
function namesTheChildCannotRead(runtime: "claude" | "codex"): string[] {
  const probe = [
    ...new Set([
      ...unreadableEnvNames({}),
      ...unreadableEnvNames({ SHIPWRIGHT_AGENT_RUNTIME: "codex" }),
      ...allSecretEnvVars(),
      ...RECORD_ONLY_CREDENTIAL_NAMES,
      "SENTRY_DSN",
      "CODEX_HOME",
      "ANTHROPIC_AUTH_TOKEN",
      "OPERATOR_DEFINED_VAR",
    ]),
  ];
  const env = Object.fromEntries(probe.map((n) => [n, `value-of-${n}`]));
  env.SHIPWRIGHT_AGENT_RUNTIME = runtime;
  const child = buildChildEnv(env);
  return probe.filter((n) => child[n] !== `value-of-${n}`).sort();
}

describe("unreadableEnvNames", () => {
  afterEach(() => resetChildEnvWarning());

  for (const runtime of ["claude", "codex"] as const) {
    test(`matches what the child env filter drops for a ${runtime} agent`, () => {
      expect(
        [...unreadableEnvNames({ SHIPWRIGHT_AGENT_RUNTIME: runtime })].sort(),
      ).toEqual(namesTheChildCannotRead(runtime));
    });
  }

  test("an unset runtime counts as claude", () => {
    expect(unreadableEnvNames({})).toContain("CODEX_API_KEY");
    expect(unreadableEnvNames({})).not.toContain("ANTHROPIC_API_KEY");
  });
});

describe("renderEnvVisibilityNotice", () => {
  test("names every unreadable name", () => {
    const html = renderEnvVisibilityNotice({});
    for (const n of unreadableEnvNames({})) {
      expect(html).toContain(`<span class="mono">${n}</span>`);
    }
    expect(html).toContain("cannot read values set under these names");
  });

  test("says brokered tokens show as a placeholder", () => {
    const html = renderEnvVisibilityNotice({});
    expect(html).toContain(
      '<span class="mono">GH_TOKEN</span>, <span class="mono">SHIPWRIGHT_TASK_STORE_TOKEN</span> and <span class="mono">SHIPWRIGHT_CHAT_SERVICE_TOKEN</span>',
    );
    expect(html).toContain("placeholder");
  });
});
