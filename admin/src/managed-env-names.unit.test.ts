/**
 * admin/src/managed-env-names.unit.test.ts
 * The list of names managed elsewhere and the check of a caller's variables.
 */

import { describe, expect, it } from "bun:test";
import { RUNTIME_CREDENTIAL_NAMES } from "./agent-runtime-credentials.ts";
import { SLACK_APP_ENV_NAMES } from "./agent-slack-app.ts";
import {
  assertTemplateEnvKeyAllowed,
  TEMPLATE_ENV_DENYLIST,
} from "./agent-template-items.ts";
import {
  assertManagedEnvWrite,
  MANAGED_ENV_NAMES,
  ManagedEnvNameError,
  managedEnvNamesMessage,
  whereToSetManagedName,
} from "./managed-env-names.ts";
import { MODEL_CREDENTIAL_ENV_NAMES } from "./model-sign-in.ts";

const store = (values: Record<string, string>, secretKeys: string[] = []) => ({
  getValue: async (_agentId: string, key: string) => values[key] ?? null,
  getByAgentId: async () => ({ secretKeys }),
});

describe("managed env names", () => {
  it("covers stored tokens, chat app values and model sign-in values", () => {
    for (const name of [
      ...RUNTIME_CREDENTIAL_NAMES,
      ...SLACK_APP_ENV_NAMES,
      ...MODEL_CREDENTIAL_ENV_NAMES,
      "SHIPWRIGHT_AGENT_API_KEY",
    ]) {
      expect(MANAGED_ENV_NAMES).toContain(name);
      expect(whereToSetManagedName(name)).toBeTruthy();
    }
  });

  it("leaves ordinary variables alone", () => {
    for (const name of [
      "SENTRY_DSN",
      "ANTHROPIC_BASE_URL",
      "ELEVENLABS_VOICE_ID",
      "SHIPWRIGHT_TASK_STORE_TOKEN",
      "toString",
    ]) {
      expect(whereToSetManagedName(name)).toBeNull();
    }
  });

  it("names every refused name once per place", () => {
    const message = managedEnvNamesMessage([
      "SLACK_BOT_TOKEN",
      "SLACK_APP_TOKEN",
      "WIDGET_MODE",
    ]);
    expect(message).toStartWith(
      "SLACK_BOT_TOKEN, SLACK_APP_TOKEN cannot be set as a variable.",
    );
    expect(message).not.toContain("WIDGET_MODE");
  });

  it("refuses every leftover when the store cannot be read", async () => {
    await expect(
      assertManagedEnvWrite({
        agentId: "a",
        env: { GH_TOKEN: "v" },
        store: {},
      }),
    ).rejects.toThrow(ManagedEnvNameError);
  });

  it("a mask stands only for a secret leftover", async () => {
    await expect(
      assertManagedEnvWrite({
        agentId: "a",
        env: { GH_TOKEN: "***" },
        store: store({ GH_TOKEN: "v" }, ["GH_TOKEN"]),
      }),
    ).resolves.toEqual({ env: { GH_TOKEN: "v" }, secretKeys: undefined });
    await expect(
      assertManagedEnvWrite({
        agentId: "a",
        env: { GH_TOKEN: "***" },
        store: store({ GH_TOKEN: "v" }),
      }),
    ).rejects.toThrow(ManagedEnvNameError);
  });

  it.each(["***", "v"])(
    "a secret leftover sent as %s stays secret whatever the caller marks",
    async (value) => {
      const { env, secretKeys } = await assertManagedEnvWrite({
        agentId: "a",
        env: { GH_TOKEN: value, WIDGET_MODE: "on" },
        secretKeys: new Set(),
        store: store({ GH_TOKEN: "v" }, ["GH_TOKEN"]),
      });
      expect(env).toEqual({ GH_TOKEN: "v", WIDGET_MODE: "on" });
      expect([...(secretKeys ?? [])]).toEqual(["GH_TOKEN"]);
    },
  );

  it("a readable leftover takes the flag the caller gives", async () => {
    const write = (secretKeys: Set<string>) =>
      assertManagedEnvWrite({
        agentId: "a",
        env: { GH_TOKEN: "v" },
        secretKeys,
        store: store({ GH_TOKEN: "v" }),
      });
    expect((await write(new Set())).secretKeys).toEqual(new Set());
    expect((await write(new Set(["GH_TOKEN"]))).secretKeys).toEqual(
      new Set(["GH_TOKEN"]),
    );
  });

  it("leaves a federated agent's Anthropic names to the env service", async () => {
    const opts = {
      agentId: "a",
      store: store({}),
      isFederated: async () => true,
    };
    await expect(
      assertManagedEnvWrite({ ...opts, env: { ANTHROPIC_API_KEY: "v" } }),
    ).resolves.toMatchObject({ env: { ANTHROPIC_API_KEY: "v" } });
    await expect(
      assertManagedEnvWrite({
        ...opts,
        env: { ANTHROPIC_API_KEY: "v", GH_TOKEN: "v" },
      }),
    ).rejects.toThrow("GH_TOKEN cannot be set");
  });
});

describe("assertTemplateEnvKeyAllowed", () => {
  it("says where to set every key a template refuses", () => {
    for (const key of TEMPLATE_ENV_DENYLIST) {
      expect(() => assertTemplateEnvKeyAllowed(key)).toThrow(
        /in a template\. (Set it|The platform)/,
      );
    }
  });
});
