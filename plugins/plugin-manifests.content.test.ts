/**
 * plugins/plugin-manifests.content.test.ts
 *
 * Keeps the baked marketplace manifest, the plugin manifest and the runtime
 * Dockerfile COPY list in sync (no docker needed).
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PLUGINS_DIR = import.meta.dir;
const REPO_ROOT = join(PLUGINS_DIR, "..");
const MARKETPLACE_PATH = join(REPO_ROOT, ".claude-plugin", "marketplace.json");
const DOCKERFILE = readFileSync(
  join(REPO_ROOT, "runtime", "Dockerfile"),
  "utf8",
);

const marketplace = JSON.parse(readFileSync(MARKETPLACE_PATH, "utf8")) as {
  name: string;
  plugins: { name: string; source: string }[];
};

describe("baked marketplace manifests", () => {
  test("marketplace is named app-vitals-agent", () => {
    expect(marketplace.name).toBe("app-vitals-agent");
  });

  test("marketplace lives at the repo root, not under plugins/", () => {
    expect(existsSync(MARKETPLACE_PATH)).toBe(true);
    expect(
      existsSync(join(PLUGINS_DIR, ".claude-plugin", "marketplace.json")),
    ).toBe(false);
    for (const entry of marketplace.plugins) {
      expect(entry.source).toMatch(/^\.\/plugins\//);
    }
  });

  test("each marketplace plugin has a plugin.json that agrees on name", () => {
    expect(marketplace.plugins.length).toBeGreaterThan(0);
    for (const entry of marketplace.plugins) {
      const manifest = join(
        REPO_ROOT,
        entry.source,
        ".claude-plugin",
        "plugin.json",
      );
      expect(existsSync(manifest), manifest).toBe(true);
      const plugin = JSON.parse(readFileSync(manifest, "utf8"));
      expect(plugin.name).toBe(entry.name);
      expect(plugin.version).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  test("slack-say ships in agent-platform as a skill only", () => {
    const root = join(PLUGINS_DIR, "agent-platform");
    expect(existsSync(join(root, "skills", "slack-say", "SKILL.md"))).toBe(
      true,
    );
    expect(existsSync(join(root, "scripts", "slack-say.ts"))).toBe(false);
    expect(existsSync(join(root, "scripts", "slack-say.unit.test.ts"))).toBe(
      false,
    );
  });

  test("Dockerfile bakes .claude-plugin/ and plugins/ side by side in the marketplace root", () => {
    const root = `/opt/shipwright/marketplaces/${marketplace.name}`;
    expect(DOCKERFILE).toMatch(
      /^COPY \.claude-plugin\/ \.\/\.claude-plugin\/$/m,
    );
    expect(DOCKERFILE).toMatch(/^COPY plugins\/ \.\/plugins\/$/m);
    expect(DOCKERFILE).toContain(
      `COPY --from=build --chown=1000:1000 /app/.claude-plugin ${root}/.claude-plugin/`,
    );
    expect(DOCKERFILE).toContain(
      `COPY --from=build --chown=1000:1000 /app/plugins ${root}/plugins/`,
    );
  });

  test("Dockerfile also bakes the Codex marketplace manifest dir", () => {
    const root = `/opt/shipwright/marketplaces/${marketplace.name}`;
    expect(DOCKERFILE).toMatch(/^COPY \.agents\/ \.\/\.agents\/$/m);
    expect(DOCKERFILE).toContain(
      `COPY --from=build --chown=1000:1000 /app/.agents ${root}/.agents/`,
    );
  });

  test("agent-platform ships a square PNG icon and a README", () => {
    const root = join(PLUGINS_DIR, "agent-platform");
    const icon = readFileSync(join(root, ".claude-plugin", "icon.png"));
    expect(icon.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    const width = icon.readUInt32BE(16);
    const height = icon.readUInt32BE(20);
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(512);
    expect(width).toBeLessThanOrEqual(2048);
    expect(icon.length).toBeLessThan(2 * 1024 * 1024);
    expect(existsSync(join(root, "README.md"))).toBe(true);
  });
});

describe("Codex manifests", () => {
  const codexMarketplacePath = join(
    REPO_ROOT,
    ".agents",
    "plugins",
    "marketplace.json",
  );
  const codexMarketplace = JSON.parse(
    readFileSync(codexMarketplacePath, "utf8"),
  ) as {
    name: string;
    plugins: { name: string; source: { source: string; path: string } }[];
  };

  test("Codex marketplace sits beside the Claude one with the same name and plugins", () => {
    expect(codexMarketplace.name).toBe(marketplace.name);
    expect(codexMarketplace.plugins.map((p) => p.name)).toEqual(
      marketplace.plugins.map((p) => p.name),
    );
    for (const [i, entry] of codexMarketplace.plugins.entries()) {
      expect(entry.source).toEqual({
        source: "local",
        path: marketplace.plugins[i].source,
      });
    }
  });

  test("each Codex plugin.json agrees with the Claude one and points at generated skills", () => {
    for (const entry of codexMarketplace.plugins) {
      const root = join(REPO_ROOT, entry.source.path);
      const codex = JSON.parse(
        readFileSync(join(root, ".codex-plugin", "plugin.json"), "utf8"),
      );
      const claude = JSON.parse(
        readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"),
      );
      expect(codex.name).toBe(entry.name);
      expect(codex.version).toBe(claude.version);
      expect(codex.description).toBe(claude.description);
      expect(codex.skills).toBe("./codex/skills/");
      expect(existsSync(join(root, "codex", "skills")), entry.name).toBe(true);
    }
  });
});

describe("plugin-src generation manifest", () => {
  const genManifest = JSON.parse(
    readFileSync(join(REPO_ROOT, "plugin-src", "plugin-gen.json"), "utf8"),
  ) as { mappings: { src: string; out: string; target: string }[] };

  test("maps every plugin-src tree to an existing output directory", () => {
    const trees = readdirSync(join(REPO_ROOT, "plugin-src"), {
      withFileTypes: true,
    })
      .filter((e) => e.isDirectory() && e.name !== "fragments")
      .map((e) => `plugin-src/${e.name}`);
    expect(trees.length).toBeGreaterThan(0);
    for (const tree of trees) {
      const mapping = genManifest.mappings.find((m) => m.src === tree);
      expect(mapping, `${tree} has no mapping`).toBeDefined();
      expect(existsSync(join(REPO_ROOT, mapping?.out ?? "")), tree).toBe(true);
    }
  });

  test("agent-platform renders for both claude and codex into one out dir", () => {
    const targets = genManifest.mappings
      .filter((m) => m.src === "plugin-src/agent-platform")
      .map((m) => `${m.target}:${m.out}`)
      .sort();
    expect(targets).toEqual([
      "claude:plugins/agent-platform",
      "codex:plugins/agent-platform",
    ]);
  });
});
