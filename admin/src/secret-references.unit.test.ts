/**
 * admin/src/secret-references.unit.test.ts
 * The pure rules of secret delivery: destination fingerprints, who may
 * approve a shared secret, header-safe values and bundle env composition.
 */

import { describe, expect, it } from "bun:test";
import { ForbiddenError } from "./errors.ts";
import {
  composeBundleEnv,
  decideSecretApproval,
  headerSecretValue,
  NO_ACCOUNT_SECRET_SCOPE,
  type ReferencedSecretStore,
  secretDestinationFingerprint,
} from "./secret-references.ts";
import type { ResolvedAgentSecret } from "./secret-store.ts";

const OWNER_SCOPE = { mayUseAccountSecrets: true };

function resolved(
  name: string,
  value: string,
  source: "agent" | "account" = "account",
): ResolvedAgentSecret {
  return { name, value, source, via: "agent", delivery: "exposed" };
}

const store: ReferencedSecretStore = {
  listEffectiveSecrets: async () => [
    { name: "SHARED", source: "account", via: "agent", delivery: "broker" },
    { name: "MINE", source: "agent", via: "agent", delivery: "broker" },
  ],
  resolveReferencedSecrets: async () => [],
};

const decide = (
  overrides: Partial<Parameters<typeof decideSecretApproval>[0]>,
) =>
  decideSecretApproval({
    agentId: "a1",
    names: ["SHARED"],
    fingerprint: "new",
    previous: null,
    referenceSet: true,
    scope: NO_ACCOUNT_SECRET_SCOPE,
    store,
    ...overrides,
  });

describe("secretDestinationFingerprint", () => {
  it("is stable for equal parts and differs when any part changes", () => {
    const a = secretDestinationFingerprint(["route", "acct", "https://a/"]);
    expect(secretDestinationFingerprint(["route", "acct", "https://a/"])).toBe(
      a,
    );
    expect(
      secretDestinationFingerprint(["route", "acct", "https://b/"]),
    ).not.toBe(a);
  });
});

describe("decideSecretApproval", () => {
  it("records nothing for a definition with no reference", async () => {
    expect(await decide({ names: [], scope: OWNER_SCOPE })).toBeNull();
  });

  it("approves an owner's new reference and refuses anyone else's to a shared secret", async () => {
    expect(await decide({ scope: OWNER_SCOPE })).toBe("new");
    await expect(decide({})).rejects.toBeInstanceOf(ForbiddenError);
    expect(await decide({ names: ["MINE"] })).toBeNull();
    expect(await decide({ names: ["NOT_YET"] })).toBeNull();
  });

  it("keeps an approval while the destination is unchanged", async () => {
    expect(
      await decide({
        previous: { approval: "new", fingerprint: "new" },
        referenceSet: false,
      }),
    ).toBe("new");
  });

  it("does not approve a member's row on an owner's unrelated edit", async () => {
    expect(
      await decide({
        previous: { approval: null, fingerprint: "new" },
        referenceSet: false,
        scope: OWNER_SCOPE,
      }),
    ).toBeNull();
  });

  it("carries an owner's approval to a destination the owner changes", async () => {
    expect(
      await decide({
        previous: { approval: "old", fingerprint: "old" },
        referenceSet: false,
        scope: OWNER_SCOPE,
      }),
    ).toBe("new");
    await expect(
      decide({
        previous: { approval: "old", fingerprint: "old" },
        referenceSet: false,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("headerSecretValue", () => {
  it("returns the trimmed value of an own or approved secret", () => {
    expect(headerSecretValue(resolved("A", "v-1\n"), true)).toBe("v-1");
    expect(headerSecretValue(resolved("A", "v-1", "agent"), false)).toBe("v-1");
  });

  it("returns null when missing, unapproved or unusable in a header", () => {
    expect(headerSecretValue(undefined, true)).toBeNull();
    expect(headerSecretValue(resolved("A", "v-1"), false)).toBeNull();
    for (const value of ["", "  \n", "a\nb", "a\u0000b", "snow ☃"]) {
      expect(headerSecretValue(resolved("A", value), true)).toBeNull();
    }
  });
});

describe("composeBundleEnv", () => {
  const compose = (
    env: Record<string, string>,
    secrets: ResolvedAgentSecret[],
  ) =>
    composeBundleEnv({
      agentId: "a1",
      env,
      store: { resolveExposedSecrets: async () => secrets },
    });

  it("returns the same env object when there is nothing to add", async () => {
    const env = { A: "1" };
    expect(await compose(env, [])).toBe(env);
    expect(await compose(env, [resolved("A", "2")])).toBe(env);
    expect(await composeBundleEnv({ agentId: "a1", env })).toBe(env);
  });

  it("adds secrets after the env vars and lets an env var win", async () => {
    expect(
      await compose({ A: "1" }, [resolved("A", "2"), resolved("B", "3")]),
    ).toEqual({ A: "1", B: "3" });
  });

  it("skips record-only names and values no env var can hold", async () => {
    expect(
      await compose({}, [resolved("GH_TOKEN", "x"), resolved("B", "a\u0000b")]),
    ).toEqual({});
  });
});
