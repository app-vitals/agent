/**
 * admin/src/agent-runtime-credentials.unit.test.ts
 * Pure parts of the runtime-only credential record: name and value
 * validation, the record-over-bundle merge, the best-effort admin read and
 * the env-write mirror.
 */

import { describe, expect, it } from "bun:test";
import { RECORD_ONLY_CREDENTIAL_NAMES } from "@app-vitals/agent-lib/credential-source";
import {
  GITHUB_PAT_RUNTIME_CREDENTIAL_NAMES,
  isRuntimeCredentialName,
  mirrorEnvWriteToRuntimeCredentials,
  PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES,
  RUNTIME_CREDENTIAL_NAMES,
  resolveRuntimeCredentialsOrEmpty,
  runtimeCredentialsRemovedByReplace,
  SLACK_RUNTIME_CREDENTIAL_NAMES,
  TASK_STORE_ADMIN_TOKEN_CREDENTIAL_NAMES,
  TOOLS_TOKEN_CREDENTIAL_NAMES,
  VOICE_RUNTIME_CREDENTIAL_NAMES,
  validateRuntimeCredentialValues,
  withRuntimeCredentials,
} from "./agent-runtime-credentials.ts";
import { UnprocessableEntityError } from "./errors.ts";

describe("runtime credential names", () => {
  it("accepts the Slack tokens and the voice API keys only", () => {
    expect([...SLACK_RUNTIME_CREDENTIAL_NAMES]).toEqual([
      "SLACK_BOT_TOKEN",
      "SLACK_APP_TOKEN",
    ]);
    expect(RUNTIME_CREDENTIAL_NAMES).toContain("SLACK_APP_TOKEN");
    expect([...VOICE_RUNTIME_CREDENTIAL_NAMES]).toEqual([
      "GROQ_API_KEY",
      "ELEVENLABS_API_KEY",
    ]);
    expect(isRuntimeCredentialName("GROQ_API_KEY")).toBe(true);
    expect(isRuntimeCredentialName("ELEVENLABS_API_KEY")).toBe(true);
    // The voice id is a setting, not a secret.
    expect(isRuntimeCredentialName("ELEVENLABS_VOICE_ID")).toBe(false);
    expect(isRuntimeCredentialName("SLACK_BOT_TOKEN")).toBe(true);
    expect(isRuntimeCredentialName("WIDGET_KEY")).toBe(false);
  });
});

describe("task-store admin token credential name", () => {
  it("is on the record allowlist next to the Slack tokens", () => {
    expect([...TASK_STORE_ADMIN_TOKEN_CREDENTIAL_NAMES]).toEqual([
      "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
    ]);
    expect(isRuntimeCredentialName("SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN")).toBe(
      true,
    );
    expect(
      validateRuntimeCredentialValues({
        SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "ts-admin-fake",
      }),
    ).toEqual({ SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "ts-admin-fake" });
  });

  it("uses the record value and ignores the bundle value", () => {
    const bundle = { SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "bundle-token" };
    expect(
      withRuntimeCredentials(bundle, {
        SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "record-token",
      }).SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN,
    ).toBe("record-token");
    expect(
      withRuntimeCredentials(bundle, {}).SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN,
    ).toBeUndefined();
    expect(
      withRuntimeCredentials(bundle, {
        SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "",
      }).SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN,
    ).toBeUndefined();
  });

  it("mirrors an env write of the token into the record", async () => {
    const calls: string[] = [];
    await mirrorEnvWriteToRuntimeCredentials(
      {
        set: async (_a, v) => {
          calls.push(`set:${Object.keys(v).join(",")}`);
          return [];
        },
        delete: async (_a, n) => {
          calls.push(`delete:${n.join(",")}`);
          return 1;
        },
      },
      "agent-1",
      { set: { SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "ts-admin-fake" } },
    );
    expect(calls).toEqual(["set:SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN"]);
  });
});

describe("tools token credential name", () => {
  it("is on the record allowlist and is platform-minted", () => {
    expect([...TOOLS_TOKEN_CREDENTIAL_NAMES]).toEqual([
      "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
    ]);
    expect(isRuntimeCredentialName("SHIPWRIGHT_AGENT_TOOLS_API_KEY")).toBe(
      true,
    );
    expect([...PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES]).toEqual([
      "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
    ]);
  });

  it("uses the record value and ignores the bundle value", () => {
    const bundle = { SHIPWRIGHT_AGENT_TOOLS_API_KEY: "bundle-tools" };
    expect(
      withRuntimeCredentials(bundle, {
        SHIPWRIGHT_AGENT_TOOLS_API_KEY: "record-tools",
      }).SHIPWRIGHT_AGENT_TOOLS_API_KEY,
    ).toBe("record-tools");
    expect(
      withRuntimeCredentials(bundle, {}).SHIPWRIGHT_AGENT_TOOLS_API_KEY,
    ).toBeUndefined();
  });

  it("is never mirrored from an env write, so a bulk replace keeps the minted value", async () => {
    const calls: string[] = [];
    const service = {
      set: async (_a: string, v: Record<string, string>) => {
        calls.push(`set:${Object.keys(v).join(",")}`);
        return [];
      },
      delete: async (_a: string, n: readonly string[]) => {
        calls.push(`delete:${n.join(",")}`);
        return 1;
      },
    };
    await mirrorEnvWriteToRuntimeCredentials(service, "agent-1", {
      set: { SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-fake" },
    });
    await mirrorEnvWriteToRuntimeCredentials(service, "agent-1", {
      removed: ["SHIPWRIGHT_AGENT_TOOLS_API_KEY", "SLACK_BOT_TOKEN"],
    });
    expect(calls).toEqual(["delete:SLACK_BOT_TOKEN"]);
  });
});

describe("validateRuntimeCredentialValues", () => {
  it("returns the values when every name is allowed and non-empty", () => {
    expect(
      validateRuntimeCredentialValues({ SLACK_BOT_TOKEN: "xoxb-fake" }),
    ).toEqual({ SLACK_BOT_TOKEN: "xoxb-fake" });
  });

  it("rejects an empty body, an unknown name and an empty value, naming no value", () => {
    expect(() => validateRuntimeCredentialValues({})).toThrow(
      UnprocessableEntityError,
    );
    expect(() =>
      validateRuntimeCredentialValues({ WIDGET_KEY: "sprocket-secret" }),
    ).toThrow(/WIDGET_KEY is not a runtime credential/);
    try {
      validateRuntimeCredentialValues({ WIDGET_KEY: "sprocket-secret" });
    } catch (err) {
      expect((err as Error).message).not.toContain("sprocket-secret");
    }
    expect(() =>
      validateRuntimeCredentialValues({ SLACK_APP_TOKEN: "  " }),
    ).toThrow(/SLACK_APP_TOKEN must be a non-empty string/);
  });
});

describe("withRuntimeCredentials (record only)", () => {
  it("uses the record value (the bundle value is dropped)", () => {
    expect(
      withRuntimeCredentials(
        { SLACK_BOT_TOKEN: "xoxb-bundle", OTHER: "o" },
        { SLACK_BOT_TOKEN: "xoxb-record" },
      ),
    ).toEqual({ SLACK_BOT_TOKEN: "xoxb-record", OTHER: "o" });
  });

  it("ignores a bundle value when the record has no or an empty value", () => {
    expect(
      withRuntimeCredentials(
        { SLACK_APP_TOKEN: "xapp-bundle", OTHER: "o" },
        { SLACK_APP_TOKEN: "" },
      ),
    ).toEqual({ OTHER: "o" });
    expect(withRuntimeCredentials(undefined, undefined)).toEqual({});
  });
});

describe("resolveRuntimeCredentialsOrEmpty", () => {
  it("is empty with no service or a failing read, else the values", async () => {
    expect(await resolveRuntimeCredentialsOrEmpty(undefined, "a")).toEqual({});
    expect(
      await resolveRuntimeCredentialsOrEmpty(
        {
          resolve: async () => {
            throw new Error("boom");
          },
        },
        "a",
      ),
    ).toEqual({});
    expect(
      await resolveRuntimeCredentialsOrEmpty(
        { resolve: async () => ({ SLACK_BOT_TOKEN: "xoxb-x" }) },
        "a",
      ),
    ).toEqual({ SLACK_BOT_TOKEN: "xoxb-x" });
  });
});

describe("mirrorEnvWriteToRuntimeCredentials", () => {
  const recorder = () => {
    const calls: Array<[string, string, unknown]> = [];
    return {
      calls,
      service: {
        set: async (agentId: string, values: Record<string, string>) => {
          calls.push(["set", agentId, values]);
          return [];
        },
        delete: async (agentId: string, names: readonly string[]) => {
          calls.push(["delete", agentId, [...names]]);
          return names.length;
        },
      },
    };
  };

  it("sets record names with a value and ignores other keys", async () => {
    const r = recorder();
    await mirrorEnvWriteToRuntimeCredentials(r.service, "a", {
      set: { SLACK_BOT_TOKEN: "xoxb-rotated", WIDGET_MODE: "on" },
    });
    expect(r.calls).toEqual([
      ["set", "a", { SLACK_BOT_TOKEN: "xoxb-rotated" }],
    ]);
  });

  it("deletes removed record names and names set to an empty value", async () => {
    const r = recorder();
    await mirrorEnvWriteToRuntimeCredentials(r.service, "a", {
      set: { SLACK_BOT_TOKEN: " " },
      removed: ["SLACK_APP_TOKEN", "WIDGET_MODE"],
    });
    expect(r.calls).toEqual([
      ["delete", "a", ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"]],
    ]);
  });

  it("a name both set and removed is set, not deleted", async () => {
    const r = recorder();
    await mirrorEnvWriteToRuntimeCredentials(r.service, "a", {
      set: { SLACK_APP_TOKEN: "xapp-new" },
      removed: ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"],
    });
    expect(r.calls).toEqual([
      ["set", "a", { SLACK_APP_TOKEN: "xapp-new" }],
      ["delete", "a", ["SLACK_BOT_TOKEN"]],
    ]);
  });

  it("does nothing for non-record keys or without a service", async () => {
    const r = recorder();
    await mirrorEnvWriteToRuntimeCredentials(r.service, "a", {
      set: { WIDGET_MODE: "on" },
      removed: ["WIDGET_KEY"],
    });
    expect(r.calls).toEqual([]);
    await mirrorEnvWriteToRuntimeCredentials(undefined, "a", {
      set: { SLACK_BOT_TOKEN: "xoxb-x" },
    });
  });
});

describe("record-only names", () => {
  it("match the record allowlist minus the GitHub PAT, which keeps its bundle fallback", () => {
    expect([...RECORD_ONLY_CREDENTIAL_NAMES].sort()).toEqual(
      RUNTIME_CREDENTIAL_NAMES.filter(
        (n) => !GITHUB_PAT_RUNTIME_CREDENTIAL_NAMES.includes(n),
      ).sort(),
    );
    expect(RECORD_ONLY_CREDENTIAL_NAMES).not.toContain("GH_TOKEN");
  });
});

describe("GitHub PAT credential name", () => {
  it("is accepted by the record", () => {
    expect([...GITHUB_PAT_RUNTIME_CREDENTIAL_NAMES]).toEqual(["GH_TOKEN"]);
    expect(isRuntimeCredentialName("GH_TOKEN")).toBe(true);
    expect(validateRuntimeCredentialValues({ GH_TOKEN: "pat-fake" })).toEqual({
      GH_TOKEN: "pat-fake",
    });
    expect(PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES).not.toContain("GH_TOKEN");
  });

  it("prefers the record value and keeps the bundle value as the fallback", () => {
    const bundle = { GH_TOKEN: "bundle-pat" };
    expect(
      withRuntimeCredentials(bundle, { GH_TOKEN: "record-pat" }).GH_TOKEN,
    ).toBe("record-pat");
    expect(withRuntimeCredentials(bundle, {}).GH_TOKEN).toBe("bundle-pat");
  });

  it("mirrors env writes into the record, so a rotated bundle PAT is never shadowed", async () => {
    const calls: string[] = [];
    const service = {
      set: async (_a: string, v: Record<string, string>) => {
        calls.push(`set:${Object.keys(v).join(",")}`);
        return [];
      },
      delete: async (_a: string, n: readonly string[]) => {
        calls.push(`delete:${n.join(",")}`);
        return 1;
      },
    };
    await mirrorEnvWriteToRuntimeCredentials(service, "a", {
      set: { GH_TOKEN: "pat-rotated" },
    });
    await mirrorEnvWriteToRuntimeCredentials(service, "a", {
      removed: ["GH_TOKEN"],
    });
    expect(calls).toEqual(["set:GH_TOKEN", "delete:GH_TOKEN"]);
  });
});

describe("runtimeCredentialsRemovedByReplace", () => {
  it("removes an omitted PAT only when the env held it", () => {
    expect(runtimeCredentialsRemovedByReplace({}, [])).not.toContain(
      "GH_TOKEN",
    );
    expect(runtimeCredentialsRemovedByReplace({}, ["OTHER"])).not.toContain(
      "GH_TOKEN",
    );
    expect(runtimeCredentialsRemovedByReplace({}, ["GH_TOKEN"])).toContain(
      "GH_TOKEN",
    );
  });

  it("keeps a PAT the new env supplies", () => {
    expect(
      runtimeCredentialsRemovedByReplace({ GH_TOKEN: "pat-fake" }, [
        "GH_TOKEN",
      ]),
    ).not.toContain("GH_TOKEN");
  });

  it("removes every other omitted record name, held or not", () => {
    const removed = runtimeCredentialsRemovedByReplace(
      { GROQ_API_KEY: "groq-fake" },
      [],
    );
    expect(removed).toContain("SLACK_BOT_TOKEN");
    expect(removed).toContain("ELEVENLABS_API_KEY");
    expect(removed).not.toContain("GROQ_API_KEY");
  });
});
