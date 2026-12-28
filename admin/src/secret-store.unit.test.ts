/**
 * admin/src/secret-store.unit.test.ts
 * Pure rules of the secret store: name and value validation (messages never
 * carry a value), the platform-only exposure rule (shared with the child-env
 * denylist, case variants included) and the precedence of an agent's
 * effective secrets.
 */

import { describe, expect, it } from "bun:test";
import { RUNTIME_ONLY_ENV_VARS } from "@app-vitals/agent-lib/child-env";
import { ApiError } from "./errors.ts";
import {
  assertDeliveryAllowed,
  effectiveDelivery,
  isPlatformOnlySecretName,
  pickEffectiveSecrets,
  validateSecretDelivery,
  validateSecretName,
  validateSecretValue,
} from "./secret-store.ts";

const VALUE = "made-up-widget-secret-value";

function errorOf(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error("expected an ApiError");
}

describe("validateSecretName", () => {
  it("accepts upper-case env-var names", () => {
    for (const n of ["WIDGET_TOKEN", "_X", "A1", "A".repeat(128)]) {
      expect(validateSecretName(n)).toBe(n);
    }
  });

  it("refuses lower or mixed case, bad characters, empty and over-long names", () => {
    for (const n of [
      "widget_token",
      "Widget_Token",
      "1WIDGET",
      "WIDGET-TOKEN",
      "WIDGET TOKEN",
      "",
      "A".repeat(129),
    ]) {
      const err = errorOf(() => validateSecretName(n));
      expect(err.statusCode).toBe(422);
    }
  });
});

describe("validateSecretValue", () => {
  it("accepts a non-empty string", () => {
    expect(validateSecretValue(VALUE)).toBe(VALUE);
  });

  it("refuses empty, blank, non-string and over-long values without echoing them", () => {
    const long = `${VALUE}${"x".repeat(70_000)}`;
    for (const v of ["", "   ", 42, null, long]) {
      const err = errorOf(() => validateSecretValue(v));
      expect(err.statusCode).toBe(422);
      expect(err.message).not.toContain(VALUE);
      expect(err.message).not.toContain("xxxx");
    }
  });
});

describe("validateSecretDelivery", () => {
  it("accepts broker and exposed, refuses anything else", () => {
    expect(validateSecretDelivery("broker")).toBe("broker");
    expect(validateSecretDelivery("exposed")).toBe("exposed");
    expect(errorOf(() => validateSecretDelivery("env")).statusCode).toBe(422);
  });
});

describe("platform-only names", () => {
  it("uses the child-env denylist (chat and voice tokens) as its source", () => {
    for (const n of RUNTIME_ONLY_ENV_VARS) {
      expect(isPlatformOnlySecretName(n)).toBe(true);
    }
    expect(isPlatformOnlySecretName("SLACK_BOT_TOKEN")).toBe(true);
    expect(isPlatformOnlySecretName("ELEVENLABS_API_KEY")).toBe(true);
    expect(isPlatformOnlySecretName("WIDGET_TOKEN")).toBe(false);
  });

  it("matches case variants", () => {
    expect(isPlatformOnlySecretName("slack_bot_token")).toBe(true);
    expect(isPlatformOnlySecretName("Groq_Api_Key")).toBe(true);
  });

  it("refuses to expose a platform-only name, allows brokering it", () => {
    const err = errorOf(() =>
      assertDeliveryAllowed("SLACK_APP_TOKEN", "exposed"),
    );
    expect(err.statusCode).toBe(422);
    expect(err.message).toContain("SLACK_APP_TOKEN");
    expect(() =>
      assertDeliveryAllowed("SLACK_APP_TOKEN", "broker"),
    ).not.toThrow();
    expect(() =>
      assertDeliveryAllowed("WIDGET_TOKEN", "exposed"),
    ).not.toThrow();
  });

  it("a stored exposed delivery on a platform-only name resolves to broker", () => {
    expect(effectiveDelivery("GROQ_API_KEY", "exposed")).toBe("broker");
    expect(effectiveDelivery("WIDGET_TOKEN", "exposed")).toBe("exposed");
    expect(effectiveDelivery("WIDGET_TOKEN", "broker")).toBe("broker");
  });
});

describe("pickEffectiveSecrets", () => {
  const acct = (name: string, secretId: string, delivery = "broker") => ({
    name,
    secretId,
    attachmentId: `att-${secretId}`,
    delivery: delivery as "broker" | "exposed",
  });

  it("is empty with nothing attached and no own secrets", () => {
    expect(
      pickEffectiveSecrets({
        own: [],
        direct: [],
        typeTemplate: [],
        anyTemplate: [],
      }),
    ).toEqual([]);
  });

  it("an agent secret overrides an account secret of the same name", () => {
    const out = pickEffectiveSecrets({
      own: [{ id: "own-1", name: "WIDGET_TOKEN", delivery: "broker" }],
      direct: [acct("WIDGET_TOKEN", "s1", "exposed")],
      typeTemplate: [acct("WIDGET_TOKEN", "s2")],
      anyTemplate: [],
    });
    expect(out).toEqual([
      {
        name: "WIDGET_TOKEN",
        source: "agent",
        via: "agent",
        delivery: "broker",
        agentSecretId: "own-1",
        overrides: ["s1", "s2"],
      },
    ]);
  });

  it("direct attachment beats the type template, which beats the all-types template", () => {
    const out = pickEffectiveSecrets({
      own: [],
      direct: [acct("A_TOKEN", "d1", "exposed")],
      typeTemplate: [acct("A_TOKEN", "t1"), acct("B_TOKEN", "t2", "exposed")],
      anyTemplate: [acct("B_TOKEN", "x1"), acct("C_TOKEN", "x2")],
    });
    expect(
      out.map((e) => [e.name, e.source, e.via, e.delivery, e.secretId]),
    ).toEqual([
      ["A_TOKEN", "account", "agent", "exposed", "d1"],
      ["B_TOKEN", "account", "template", "exposed", "t2"],
      ["C_TOKEN", "account", "template", "broker", "x2"],
    ]);
  });

  it("downgrades an exposed platform-only name to broker on every source", () => {
    const out = pickEffectiveSecrets({
      own: [{ id: "o", name: "SLACK_BOT_TOKEN", delivery: "exposed" }],
      direct: [acct("GROQ_API_KEY", "d", "exposed")],
      typeTemplate: [acct("ELEVENLABS_API_KEY", "t", "exposed")],
      anyTemplate: [],
    });
    expect(out.every((e) => e.delivery === "broker")).toBe(true);
  });
});
