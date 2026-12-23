/**
 * admin/src/admin-ui-allowed-services-pages.unit.test.ts
 * Rendering of the allowed services page, the agent services card and the
 * rejection parser (AENV-2.4).
 */

import { describe, expect, it } from "bun:test";
import { SUGGESTED_SERVICES } from "./account-allowed-services.ts";
import {
  type AllowedServicesPageOpts,
  allowedServicesAddPath,
  parseServicesRejection,
  renderAgentServicesCard,
  renderAllowedServicesPage,
} from "./admin-ui-allowed-services-pages.ts";
import { INLINE_HELP } from "./admin-ui-help-catalogue.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;

function opts(
  over: Partial<AllowedServicesPageOpts> = {},
): AllowedServicesPageOpts {
  return {
    userEmail: "admin@example.com",
    isAdmin: true,
    accountOptions: [{ value: "acct-1", label: "Example <Co>" }],
    accountId: "acct-1",
    entries: [],
    registries: [{ id: "r1", name: "hub", host: "docker.io" }],
    suggestions: SUGGESTED_SERVICES,
    ...over,
  };
}

describe("renderAllowedServicesPage", () => {
  it("renders the add form, suggestions and an empty state", () => {
    const html = renderAllowedServicesPage(opts());
    expect(html).toContain('id="add-allowed-service"');
    expect(html).toContain('name="ref"');
    expect(html).toContain("No images are approved yet.");
    expect(html).toContain('data-suggestion="postgres:16"');
    expect(html).toContain("Example &lt;Co&gt;");
  });

  it("suggestions are plain links that approve nothing", () => {
    const html = renderAllowedServicesPage(opts());
    const link = html.match(/<a[^>]*data-suggestion="redis:7"[^>]*>/)?.[0];
    expect(link).toContain("?account=acct-1&amp;ref=redis%3A7");
    // No confirm form is rendered until a lookup produced a preview.
    expect(html).not.toContain('id="allowed-service-preview"');
    expect(html).not.toContain('action="/admin/settings/allowed-services/add"');
  });

  it("pre-fills the reference field and escapes it", () => {
    const html = renderAllowedServicesPage(opts({ reference: 'x"><b>' }));
    expect(html).toContain('value="x&quot;&gt;&lt;b&gt;"');
    expect(html).not.toContain("<b>");
  });

  it("shows the resolved digest with a confirm form", () => {
    const html = renderAllowedServicesPage(
      opts({
        preview: {
          registryId: "r1",
          registryHost: "docker.io",
          repository: "postgres",
          tag: "16",
          digest: DIGEST,
        },
      }),
    );
    expect(html).toContain('id="allowed-service-preview"');
    expect(html).toContain(DIGEST);
    expect(html).toContain('action="/admin/settings/allowed-services/add"');
    expect(html).toContain(`name="digest" value="${DIGEST}"`);
  });

  it("lists entries with a remove form and escapes values", () => {
    const html = renderAllowedServicesPage(
      opts({
        entries: [
          {
            id: "e1",
            registryHost: "docker.io",
            repository: "postgres",
            tag: "16",
            digest: DIGEST,
            scanStatus: "not_scanned",
            approvedBy: "<i>ops</i>",
          },
        ],
      }),
    );
    expect(html).toContain('data-allowed-service="e1"');
    expect(html).toContain('action="/admin/settings/allowed-services/delete"');
    expect(html).toContain("&lt;i&gt;ops&lt;/i&gt;");
    expect(html).not.toContain("<i>ops");
  });

  it("flags an account with no registry and shows errors escaped", () => {
    const html = renderAllowedServicesPage(
      opts({ registries: [], error: "bad <thing>" }),
    );
    expect(html).toContain("data-no-registries");
    expect(html).toContain("bad &lt;thing&gt;");
  });
});

describe("renderAgentServicesCard", () => {
  it("shows the inline sentence and keeps the tooltip", () => {
    const html = renderAgentServicesCard("a1", { text: "" });
    expect(html).toContain('data-inline-help="agent-services"');
    expect(html).toContain(INLINE_HELP["agent-services"]);
    expect(html).toContain('id="help-agent-services"');
  });

  it("renders the textarea with the stored text escaped", () => {
    const html = renderAgentServicesCard("a1", { text: "services:\n  x: <1>" });
    expect(html).toContain('action="/admin/agents/a1/services"');
    expect(html).toContain("&lt;1&gt;");
    expect(html).not.toContain("data-services-error");
  });

  it("an unsupported key error names the key and offers no allowlist action", () => {
    const html = renderAgentServicesCard("a1", {
      text: "",
      error: 'service "db": unsupported key "build"',
    });
    expect(html).toContain("data-services-error");
    expect(html).toContain("unsupported key &quot;build&quot;");
    expect(html).not.toContain("data-add-to-allowlist");
  });

  it("a non-allowlisted image error links to the pre-filled add form", () => {
    const html = renderAgentServicesCard("a1", {
      text: "",
      error: 'Image "redis:7" is not on the account allowlist',
      rejectedImage: "redis:7",
      accountId: "acct-1",
    });
    expect(html).toContain('data-add-to-allowlist="redis:7"');
    expect(html).toContain(
      'href="/admin/settings/allowed-services?account=acct-1&amp;ref=redis%3A7#add-allowed-service"',
    );
  });
});

describe("allowedServicesAddPath", () => {
  it("omits the account when unknown", () => {
    expect(allowedServicesAddPath(undefined, "a:1")).toBe(
      "/admin/settings/allowed-services?ref=a%3A1#add-allowed-service",
    );
  });
});

describe("parseServicesRejection", () => {
  it("reads the image from the structured action", () => {
    expect(
      parseServicesRejection(
        {
          error: "nope",
          code: "image_not_allowlisted",
          image: "other:1",
          action: { type: "add_to_allowlist", image: "redis:7" },
        },
        "fallback",
      ),
    ).toEqual({ error: "nope", image: "redis:7" });
  });

  it("does not scrape the message when no action is present", () => {
    expect(
      parseServicesRejection(
        { error: 'Image "redis:7" is not on the account allowlist' },
        "fallback",
      ),
    ).toEqual({ error: 'Image "redis:7" is not on the account allowlist' });
  });

  it("falls back for unrecognized bodies", () => {
    expect(parseServicesRejection(null, "fb")).toEqual({ error: "fb" });
    expect(parseServicesRejection({ action: 5 }, "fb")).toEqual({
      error: "fb",
    });
  });
});

describe("renderAgentServicesCard allowlist action by viewer (config-ux-2.6)", () => {
  const rejected = {
    text: "",
    error: 'Image "redis:7" is not on the account allowlist',
    rejectedImage: "redis:7",
    accountId: "acct-1",
  };

  it("viewers who can configure the account (default) get Add to allowlist", () => {
    for (const extra of [{}, { canConfigureAccount: true }]) {
      const html = renderAgentServicesCard("a1", { ...rejected, ...extra });
      expect(html).toContain('data-add-to-allowlist="redis:7"');
      expect(html).toContain("Add to allowlist");
      expect(html).not.toContain("Ask an account owner or admin");
    }
  });

  it("viewers who cannot configure the account see the ask-an-owner message and no action", () => {
    const html = renderAgentServicesCard("a1", {
      ...rejected,
      canConfigureAccount: false,
    });
    expect(html).toContain(
      "Ask an account owner or admin to approve this image",
    );
    expect(html).not.toContain("data-add-to-allowlist");
    expect(html).not.toContain("Add to allowlist");
  });

  it("shows the allowed services link only when given, and keeps the ask-an-owner wording for members", () => {
    const link = { text: "Allowed services", href: "/admin/settings/x?a=1" };
    const withLink = renderAgentServicesCard("a1", { text: "", links: [link] });
    expect(withLink).toContain('data-setting-link="services"');
    expect(withLink).toContain('href="/admin/settings/x?a=1"');
    const member = renderAgentServicesCard("a1", {
      ...rejected,
      canConfigureAccount: false,
    });
    expect(member).not.toContain("data-setting-link");
    expect(member).toContain("Ask an account owner or admin");
  });

  it("without a rejected image neither the action nor the message shows", () => {
    const html = renderAgentServicesCard("a1", {
      text: "",
      canConfigureAccount: false,
    });
    expect(html).not.toContain("Ask an account owner or admin");
    expect(html).not.toContain("data-add-to-allowlist");
  });
});

describe("renderAgentServicesCard readiness (AENV-3.4)", () => {
  it("lists each service's readiness with a reset button", () => {
    const html = renderAgentServicesCard("agent-1", {
      text: "",
      readiness: [
        { service: "db", state: "ready" },
        { service: "cache", state: "not_ready" },
        { service: "queue", state: "missing" },
      ],
    });
    expect(html).toContain('data-service-readiness="db"');
    expect(html).toContain('data-state="ready"');
    expect(html).toContain('data-state="not_ready"');
    expect(html).toContain('data-state="missing"');
    expect(html).toContain("Not ready");
    expect(html).toContain('action="/admin/agents/agent-1/services/db/reset"');
    expect(html).toContain("Reset");
  });

  it("renders no readiness list without services", () => {
    expect(renderAgentServicesCard("agent-1", { text: "" })).not.toContain(
      "data-service-readiness",
    );
    expect(
      renderAgentServicesCard("agent-1", { text: "", readiness: [] }),
    ).not.toContain("data-service-readiness");
  });

  it("escapes service names in text and path", () => {
    const html = renderAgentServicesCard("agent-1", {
      text: "",
      readiness: [{ service: "<b>x/y", state: "ready" }],
    });
    expect(html).not.toContain("<b>");
    expect(html).toContain("/services/%3Cb%3Ex%2Fy/reset");
  });

  it("shows a reset notice or error", () => {
    const html = renderAgentServicesCard("agent-1", {
      text: "",
      readiness: [{ service: "db", state: "ready" }],
      resetNotice: "Service db restarted.",
    });
    expect(html).toContain("Service db restarted.");
  });
});
