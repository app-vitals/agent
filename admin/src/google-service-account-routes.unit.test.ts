/**
 * Credential routes and template items with a `google-service-account:EMAIL`
 * source: validation, the template reconcile classification and the admin UI
 * choice. Pure functions, no DB.
 */

import { describe, expect, it } from "bun:test";
import {
  readCredentialRouteForm,
  renderCredentialRoutesCard,
  toCredentialRouteItem,
} from "./admin-ui-credential-routes.ts";
import { credentialRoutePayloadFromForm } from "./admin-ui-templates.ts";
import { renderTemplatesPage } from "./admin-ui-templates-pages.ts";
import {
  type AgentCredentialRouteView,
  validateCredentialRouteInput,
} from "./agent-credential-routes.ts";
import {
  type CredentialRouteRowState,
  credentialRouteRowFieldsOf,
  normalizeTemplateCredentialRoute,
  planTemplateCredentialRoutes,
} from "./agent-template-credential-routes.ts";
import { UnprocessableEntityError } from "./errors.ts";
import {
  GOOGLE_READER,
  GOOGLE_UNLISTED,
} from "./google-service-account.fixtures.ts";

const SOURCE = `google-service-account:${GOOGLE_READER}`;
/** Reading log entries is a POST to one endpoint; everything else is a GET. */
const policy = {
  methods: ["GET"],
  paths: ["/v2/**"],
  rules: [{ method: "POST", path: "/v2/entries:list" }],
};
const input = {
  name: "logs",
  kind: "http",
  upstream: "https://logging.googleapis.com/",
  credentialSource: SOURCE,
  policy,
};

describe("validateCredentialRouteInput", () => {
  it("accepts an http route to a Google API and keeps no literal", () => {
    expect(validateCredentialRouteInput(input)).toMatchObject({
      googleServiceAccount: GOOGLE_READER,
      literal: null,
      policy,
    });
  });

  it("refuses other kinds, other hosts, bad emails and a value", () => {
    for (const over of [
      { kind: "git" },
      { kind: "gh" },
      { kind: "npm", scopes: ["@example-scope"] },
      { upstream: "https://api.example.com" },
      { upstream: "http://logging.googleapis.com" },
      { upstream: "https://logging.googleapis.com.example.com" },
      { credentialSource: "google-service-account:" },
      { credentialSource: "google-service-account:someone@example.com" },
      { credentialSource: `${SOURCE}/../x` },
      { credentialValue: "made-up-value" },
    ]) {
      expect(() => validateCredentialRouteInput({ ...input, ...over })).toThrow(
        UnprocessableEntityError,
      );
    }
  });
});

describe("template items", () => {
  const { name: _name, ...payload } = input;

  it("normalizes a keyless item and refuses secretScope on it", () => {
    expect(
      normalizeTemplateCredentialRoute("logs", {
        ...payload,
        urlEnvVar: "LOGS_URL",
      }),
    ).toEqual({
      kind: "http",
      upstream: input.upstream,
      policy,
      enabled: true,
      credentialSource: SOURCE,
      urlEnvVar: "LOGS_URL",
    } as never);
    expect(() =>
      normalizeTemplateCredentialRoute("logs", {
        ...payload,
        secretScope: "agent",
      }),
    ).toThrow(UnprocessableEntityError);
    expect(() => normalizeTemplateCredentialRoute("admin", payload)).toThrow(
      UnprocessableEntityError,
    );
  });

  it("updates a template row only when the account changes, and never adopts", () => {
    const want = credentialRouteRowFieldsOf({ ...payload, enabled: true });
    expect(want.googleServiceAccount).toBe(GOOGLE_READER);
    const row = (over: Partial<CredentialRouteRowState> = {}) => ({
      ...want,
      id: "r1",
      name: "logs",
      source: "template",
      sourceKind: "google-service-account",
      literalReadable: false,
      ...over,
    });
    const plan = (r: CredentialRouteRowState) =>
      planTemplateCredentialRoutes({
        template: new Map([["logs", want]]),
        rows: [r],
      });
    expect(plan(row()).update).toEqual([]);
    const changed = plan(row({ googleServiceAccount: GOOGLE_UNLISTED }));
    expect(changed.update).toHaveLength(1);
    expect(changed.rotated).toEqual([]);
    expect(
      plan(row({ sourceKind: "literal", googleServiceAccount: undefined }))
        .update,
    ).toHaveLength(1);
    const custom = plan(row({ source: "custom" }));
    expect(custom.adopt).toEqual([]);
    expect(custom.leftAlone).toEqual(["logs"]);
  });
});

describe("agent page", () => {
  const view: AgentCredentialRouteView = {
    id: "r1",
    agentId: "a1",
    name: "logs",
    kind: "http",
    upstream: input.upstream,
    credentialSource: SOURCE,
    hasLiteral: false,
    policy,
    enabled: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const item = (allowed?: string) =>
    toCredentialRouteItem(view, {
      envKeys: new Set(),
      hasGithubApp: false,
      ...(allowed
        ? { googleServiceAccountAllowed: (e: string) => e === allowed }
        : {}),
    });
  const card = (googleServiceAccounts: boolean, allowed?: string) =>
    renderCredentialRoutesCard([item(allowed)], true, {
      agentId: "a1",
      canManage: true,
      googleServiceAccounts,
    });

  it("is available only while the account is allowed", () => {
    expect(item(GOOGLE_READER).available).toBe(true);
    expect(item(GOOGLE_UNLISTED).available).toBe(false);
    expect(item().available).toBe(false);
    expect(card(true, GOOGLE_READER)).toContain(
      `Google service account ${GOOGLE_READER}`,
    );
    expect(card(true)).toContain("not in the operator&#39;s allowlist");
  });

  it("offers the choice only while the source is on", () => {
    expect(card(true)).toContain('name="googleServiceAccount"');
    expect(card(false)).not.toContain('name="googleServiceAccount"');
  });

  it("reads the choice from the form", () => {
    const form = new FormData();
    form.set("secretMode", "google");
    form.set("googleServiceAccount", ` ${GOOGLE_READER} `);
    expect(readCredentialRouteForm(form)).toMatchObject({
      googleServiceAccount: GOOGLE_READER,
    });
  });
});

describe("templates page", () => {
  const page = (googleServiceAccounts: boolean, saved = false) =>
    renderTemplatesPage({
      userEmail: "owner@example.com",
      accountOptions: [],
      specialtyOptions: [],
      accountId: "acct-1",
      specialty: "specialist",
      section: "connections",
      templateExists: true,
      items: saved
        ? [
            {
              kind: "credentialRoute",
              key: "logs",
              payload: { ...input, enabled: true },
            },
          ]
        : [],
      googleServiceAccounts,
    });

  it("offers the choice while the source is on, and keeps a saved one", () => {
    expect(page(true)).toContain('<option value="google"');
    expect(page(false)).not.toContain('<option value="google"');
    const saved = page(false, true);
    expect(saved).toContain('<option value="google" selected');
    expect(saved).toContain(`value="${GOOGLE_READER}"`);
  });

  it("maps the form to the item payload", () => {
    const form = new FormData();
    for (const [k, v] of Object.entries({
      routeKind: "http",
      upstream: input.upstream,
      methods: "GET",
      paths: "/v2/**",
      secretMode: "google",
      googleServiceAccount: GOOGLE_READER,
      enabled: "1",
    })) {
      form.set(k, v);
    }
    const mapped = credentialRoutePayloadFromForm(form);
    expect(mapped.credentialSource).toBe(SOURCE);
    expect(mapped).not.toHaveProperty("secretScope");
    expect(mapped).not.toHaveProperty("credentialValue");
  });
});
