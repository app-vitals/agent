import { describe, expect, test } from "bun:test";
import {
  BUNDLE_ENV_HANDOFF_VAR,
  createBundleEnvSync,
  encodeBundleEnvHandoff,
} from "./bundle-env.ts";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import { resolveRuntime, RUNTIME_ENV_KEY } from "./dispatching-runner.ts";
import { createPatBrokerPublisher } from "./github-auth-deps.ts";
import { withRuntimeCredentials } from "./runtime-credentials.ts";
import { buildVoiceConfig } from "./voice.ts";

type Env = Record<string, string | undefined>;

/** A server process env as the entrypoint leaves it after applying `bundle`. */
function bootedEnv(deployment: Env, bundle: Record<string, string>): Env {
  const after: Env = { ...deployment, ...bundle };
  after[BUNDLE_ENV_HANDOFF_VAR] = encodeBundleEnvHandoff({
    before: deployment,
    bundleEnv: bundle,
    after,
  });
  return after;
}

describe("encodeBundleEnvHandoff", () => {
  test("lists the applied bundle keys and the values they shadowed", () => {
    const handoff = JSON.parse(
      encodeBundleEnvHandoff({
        before: { SHADOWED: "deployment", UNRELATED: "u" },
        bundleEnv: { SHADOWED: "bundle", ADDED: "a" },
        after: { SHADOWED: "bundle", ADDED: "a", UNRELATED: "u" },
      }),
    );
    expect(handoff).toEqual({
      keys: ["SHADOWED", "ADDED"],
      shadowed: { SHADOWED: "deployment" },
    });
  });

  test("skips a bundle key that was not applied", () => {
    const handoff = JSON.parse(
      encodeBundleEnvHandoff({
        before: { SKIPPED: "deployment" },
        bundleEnv: { SKIPPED: "bundle", APPLIED: "a" },
        after: { APPLIED: "a" },
      }),
    );
    expect(handoff).toEqual({ keys: ["APPLIED"], shadowed: {} });
  });
});

describe("createBundleEnvSync: handoff", () => {
  test("removes the handoff var from the process env", () => {
    const processEnv = bootedEnv({}, { A: "1" });
    createBundleEnvSync({ processEnv });
    expect(BUNDLE_ENV_HANDOFF_VAR in processEnv).toBe(false);
  });

  test("tracks nothing when the handoff is absent or malformed", () => {
    for (const raw of [
      undefined,
      "not json",
      "null",
      "[]",
      '{"keys":"A"}',
      '{"keys":["A"],"shadowed":{"A":1}}',
    ]) {
      const processEnv: Env = { A: "1" };
      if (raw !== undefined) processEnv[BUNDLE_ENV_HANDOFF_VAR] = raw;
      const sync = createBundleEnvSync({ processEnv });
      expect(sync({})).toEqual([]);
      expect(processEnv).toEqual({ A: "1" });
    }
  });
});

describe("createBundleEnvSync: removal", () => {
  test("deletes a var applied at boot once the bundle omits it", () => {
    const processEnv = bootedEnv({}, { A: "1", B: "2" });
    const sync = createBundleEnvSync({ processEnv });
    expect(sync({ A: "1", B: "2" })).toEqual([]);
    expect(sync({ B: "2" })).toEqual(["A"]);
    expect(processEnv).toEqual({ B: "2" });
  });

  test("deletes a var added by a later sync once the bundle omits it", () => {
    const processEnv: Env = {};
    const sync = createBundleEnvSync({ processEnv });
    expect(sync({ A: "1" })).toEqual(["A"]);
    expect(sync({})).toEqual(["A"]);
    expect("A" in processEnv).toBe(false);
  });

  test("restores a deployment value shadowed at boot", () => {
    const processEnv = bootedEnv({ A: "deployment" }, { A: "bundle" });
    const sync = createBundleEnvSync({ processEnv });
    expect(sync({})).toEqual(["A"]);
    expect(processEnv).toEqual({ A: "deployment" });
    // No longer tracked: a later sync leaves it alone.
    expect(sync({})).toEqual([]);
    expect(processEnv.A).toBe("deployment");
  });

  test("restores the first value after several bundle overrides", () => {
    const processEnv: Env = { A: "deployment" };
    const sync = createBundleEnvSync({ processEnv });
    sync({ A: "one" });
    sync({ A: "two" });
    sync({});
    expect(processEnv.A).toBe("deployment");
  });

  test("keeps an empty deployment value as a value", () => {
    const processEnv = bootedEnv({ A: "" }, { A: "bundle" });
    createBundleEnvSync({ processEnv })({});
    expect(processEnv).toEqual({ A: "" });
  });

  test("never deletes a var that was present at start with no handoff entry", () => {
    const processEnv: Env = { A: "same" };
    const sync = createBundleEnvSync({ processEnv });
    sync({ A: "same" });
    expect(sync({})).toEqual([]);
    expect(processEnv.A).toBe("same");
  });

  test("never touches a var the bundle did not supply", () => {
    const processEnv = bootedEnv({ POD: "p" }, { A: "1" });
    createBundleEnvSync({ processEnv })({});
    expect(processEnv).toEqual({ POD: "p" });
  });

  test("returns names only, never values", () => {
    const processEnv: Env = {};
    const sync = createBundleEnvSync({ processEnv });
    expect(sync({ A: "value-a" })).toEqual(["A"]);
    expect(sync({ A: "value-b" })).toEqual(["A"]);
    expect(sync({ A: "value-b" })).toEqual([]);
  });

  test("calls afterRemoval only on a removal, before the bundle is applied", () => {
    const processEnv: Env = {};
    const seen: Env[] = [];
    const sync = createBundleEnvSync({
      processEnv,
      afterRemoval: () => {
        seen.push({ ...processEnv });
      },
    });
    sync({ A: "1" });
    sync({ A: "1" });
    expect(seen).toEqual([]);
    sync({ B: "2" });
    expect(seen).toEqual([{}]);
    expect(processEnv).toEqual({ B: "2" });
  });
});

describe("createBundleEnvSync: federation guard", () => {
  test("a skipped credential is not tracked", () => {
    const processEnv: Env = { ANTHROPIC_FEDERATION_RULE_ID: "rule-test" };
    const sync = createBundleEnvSync({ processEnv });
    expect(sync({ ANTHROPIC_API_KEY: "made-up" })).toEqual([]);
    sync({});
    expect(processEnv).toEqual({ ANTHROPIC_FEDERATION_RULE_ID: "rule-test" });
  });

  test("a restored credential is still dropped while federation is active", () => {
    const processEnv: Env = { ANTHROPIC_API_KEY: "deployment-made-up" };
    const sync = createBundleEnvSync({ processEnv });
    sync({ ANTHROPIC_API_KEY: "bundle-made-up" });
    processEnv.ANTHROPIC_FEDERATION_RULE_ID = "rule-test";
    sync({});
    expect("ANTHROPIC_API_KEY" in processEnv).toBe(false);
  });
});

describe("createBundleEnvSync: dependents", () => {
  test("removing the runtime selector applied at boot selects claude", () => {
    const processEnv = bootedEnv({}, { [RUNTIME_ENV_KEY]: "codex" });
    const sync = createBundleEnvSync({ processEnv });
    sync({ [RUNTIME_ENV_KEY]: "codex" });
    expect(sync({})).toEqual([RUNTIME_ENV_KEY]);
    expect(resolveRuntime(processEnv)).toBe("claude");
  });

  test("removing a per-agent voice override restores the fleet value", () => {
    const processEnv: Env = { ELEVENLABS_VOICE_ID: "fleet-voice" };
    const sync = createBundleEnvSync({ processEnv });
    sync({ ELEVENLABS_VOICE_ID: "agent-voice", PIPER_VOICE: "agent-piper" });
    sync({});
    expect(buildVoiceConfig(processEnv).voiceId).toBe("fleet-voice");
    expect(buildVoiceConfig(processEnv).piperVoice).toBeUndefined();
  });

  test("a voice key the record still supplies is kept when the bundle copy goes", () => {
    const processEnv: Env = {};
    const sync = createBundleEnvSync({ processEnv });
    const record = { GROQ_API_KEY: "groq-record" };
    sync(withRuntimeCredentials({ GROQ_API_KEY: "groq-bundle" }, record));
    expect(sync(withRuntimeCredentials({}, record))).toEqual([]);
    expect(buildVoiceConfig(processEnv).groqApiKey).toBe("groq-record");
  });

  test("removing GH_TOKEN clears the broker's default token", () => {
    const processEnv = bootedEnv({}, { GH_TOKEN: "made-up-pat" });
    const sync = createBundleEnvSync({ processEnv });
    const store = new AppTokenStore();
    const publish = createPatBrokerPublisher({
      sink: { publish: (update) => store.apply(update) },
      env: processEnv,
      isAppActive: () => false,
    });

    sync({ GH_TOKEN: "made-up-pat" });
    expect(publish()).toBe(true);
    expect(store.tokenFor(null)).toBe("made-up-pat");

    sync({});
    expect(publish()).toBe(false);
    expect(store.tokenFor(null)).toBeNull();
    expect(store.isEmpty).toBe(true);
  });
});

describe("createBundleEnvSync: suppliedNames", () => {
  test("lists the handoff keys before the first sync", () => {
    const processEnv = bootedEnv({ A: "pod", POD: "p" }, { A: "1", B: "2" });
    const sync = createBundleEnvSync({ processEnv });
    expect([...sync.suppliedNames()].sort()).toEqual(["A", "B"]);
  });

  test("is empty without a handoff until a sync applies the bundle", () => {
    const processEnv: Env = { A: "pod", POD: "p" };
    const sync = createBundleEnvSync({ processEnv });
    expect(sync.suppliedNames().size).toBe(0);
    // Also when the bundle repeats the value already there, or an empty one.
    sync({ A: "pod", EMPTY: "" });
    expect([...sync.suppliedNames()].sort()).toEqual(["A", "EMPTY"]);
  });

  test("drops a removed name and takes it back when supplied again", () => {
    const processEnv = bootedEnv({ A: "pod" }, { A: "1" });
    const sync = createBundleEnvSync({ processEnv });
    sync({});
    expect(processEnv.A).toBe("pod");
    expect(sync.suppliedNames().has("A")).toBe(false);
    sync({ A: "2" });
    expect(sync.suppliedNames().has("A")).toBe(true);
  });
});
