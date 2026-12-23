/**
 * admin/src/admin-ui-images-pages.unit.test.ts
 * Pure render tests for the registries/images pages and the agent image card.
 */

import { describe, expect, it } from "bun:test";
import {
  type AgentImageOption,
  type ImageRow,
  isBaseVersionBehind,
  type RegistryRow,
  renderAgentImageCard,
  renderImagesPage,
  renderRegistriesPage,
} from "./admin-ui-images-pages.ts";

const registry: RegistryRow = {
  id: "reg1",
  name: "main",
  host: "registry.example.com",
  repositoryPrefix: "my-org",
  hasCredential: true,
};
const image = (over: Partial<ImageRow> = {}): ImageRow => ({
  id: "img1",
  registryId: "reg1",
  repository: "my-org/agent",
  tag: "1.2.3",
  digest: `sha256:${"a".repeat(64)}`,
  resolvedAt: "2026-01-01T00:00:00.000Z",
  scanStatus: "not_scanned",
  platformBaseVersion: "1.4.0",
  ...over,
});
const agentImage = (
  over: Partial<AgentImageOption> = {},
): AgentImageOption => ({
  id: "img1",
  registryHost: "registry.example.com",
  repository: "my-org/agent",
  tag: "1.2.3",
  digest: `sha256:${"a".repeat(64)}`,
  platformBaseVersion: "1.4.0",
  ...over,
});
const base = { userEmail: "a@example.com", accountId: "acc1" };

describe("isBaseVersionBehind", () => {
  it("flags only an older known version", () => {
    expect(isBaseVersionBehind("1.3.9", "1.4.0")).toBe(true);
    expect(isBaseVersionBehind("v1.4.0", "1.4.0")).toBe(false);
    expect(isBaseVersionBehind("1.5.0", "1.4.0")).toBe(false);
    expect(isBaseVersionBehind("0.9.9", "1.0.0")).toBe(true);
  });
  it("does not flag unknown or unreadable versions", () => {
    expect(isBaseVersionBehind(null, "1.4.0")).toBe(false);
    expect(isBaseVersionBehind("1.0.0", undefined)).toBe(false);
    expect(isBaseVersionBehind("abc", "1.4.0")).toBe(false);
  });
});

describe("renderRegistriesPage", () => {
  it("lists registries, shows credential state only and a write-only field", () => {
    const html = renderRegistriesPage({ ...base, registries: [registry] });
    expect(html).toContain("registry.example.com");
    expect(html).toContain("stored");
    expect(html).toMatch(
      /name="credential"[^>]*type="password"|type="password"[^>]*name="credential"/,
    );
    expect(html).not.toMatch(/name="credential"[^>]*value=/);
  });
  it("renders per-row credential forms without any credential value", () => {
    const html = renderRegistriesPage({ ...base, registries: [registry] });
    expect(html).toContain(
      'action="/admin/settings/registries/reg1/credential"',
    );
    expect(html).toContain(
      'action="/admin/settings/registries/reg1/credential/clear"',
    );
    expect(html).toContain("Replace credential");
    expect(html).toContain('autocomplete="new-password"');
    expect(html).not.toMatch(/name="credential"[^>]*value=/);
  });
  it("offers Set (and no Clear) for a registry without a credential", () => {
    const html = renderRegistriesPage({
      ...base,
      registries: [{ ...registry, hasCredential: false }],
    });
    expect(html).toContain("Set credential");
    expect(html).not.toContain("credential/clear");
  });
  it("shows the empty state and escapes values", () => {
    expect(renderRegistriesPage({ ...base, registries: [] })).toContain(
      "No registries yet",
    );
    const html = renderRegistriesPage({
      ...base,
      registries: [{ ...registry, name: "<script>x</script>" }],
    });
    expect(html).not.toContain("<script>x</script>");
  });
});

describe("renderImagesPage", () => {
  it("shows digest, entered tag, base version and 'not scanned'", () => {
    const html = renderImagesPage({
      ...base,
      registries: [registry],
      images: [image()],
      latestVersion: "1.4.0",
    });
    expect(html).toContain(`sha256:${"a".repeat(64)}`);
    expect(html).toContain("1.2.3");
    expect(html).toContain("1.4.0");
    expect(html).toContain("not scanned");
    expect(html).toContain("re-resolve");
  });
  it("flags an image behind the latest release but not one at it", () => {
    const behind = renderImagesPage({
      ...base,
      registries: [registry],
      images: [image({ platformBaseVersion: "1.3.0" })],
      latestVersion: "1.4.0",
    });
    expect(behind).toContain('data-drift="behind"');
    const current = renderImagesPage({
      ...base,
      registries: [registry],
      images: [image()],
      latestVersion: "1.4.0",
    });
    expect(current).not.toContain("data-drift");
  });
  it("asks for a registry first when there is none", () => {
    expect(renderImagesPage({ ...base, registries: [], images: [] })).toContain(
      "registry</a> first",
    );
  });
});

describe("renderAgentImageCard", () => {
  it("preselects the assigned image, lists resolved images and flags drift", () => {
    const html = renderAgentImageCard({
      agentId: "ag1",
      imageId: "img1",
      images: [
        agentImage({ platformBaseVersion: "1.0.0" }),
        agentImage({ id: "img2", digest: null }),
      ],
      latestVersion: "1.4.0",
    });
    expect(html).toContain('action="/admin/agents/ag1/image"');
    expect(html).toMatch(/value="img1" selected/);
    expect(html).not.toContain('value="img2"');
    expect(html).toContain('data-drift="behind"');
    expect(html).toContain("registry.example.com/my-org/agent:1.2.3");
  });

  it("renders the Images and Registries links only when given", () => {
    const opts = { agentId: "ag1", imageId: null, images: [] };
    expect(renderAgentImageCard(opts)).not.toContain("data-setting-link");
    const html = renderAgentImageCard({
      ...opts,
      links: [
        { text: "Images", href: "/admin/settings/images" },
        { text: "Registries", href: "/admin/settings/registries" },
      ],
    });
    expect(html).toContain('href="/admin/settings/images"');
    expect(html).toContain('href="/admin/settings/registries"');
  });
});
