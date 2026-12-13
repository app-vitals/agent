import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  getHelpEntry,
  HELP_CATALOGUE,
  helpDocsHref,
  renderHelpTip,
} from "./admin-ui-help-catalogue.ts";
import { ADMIN_DOCS_BASE_URL } from "./admin-ui-info-tip.ts";

const ids = Object.keys(HELP_CATALOGUE);

describe("help catalogue", () => {
  test("has the expected ids", () => {
    expect(ids.sort()).toEqual(
      [
        "account-status",
        "allowed-services",
        "agent-services",
        "account-trial-expires",
        "audit-event-outcome",
        "badge-from-helm-values",
        "badge-user-can-push",
        "badge-user-cannot-push",
        "github-app-id",
        "cron-system-vs-custom",
        "cron-schedule",
        "cron-precheck",
        "cron-target",
        "template-following-detached",
        "template-row-source",
        "agent-policy",
        "task-store-tokens",
        "owner-identities",
        "tools-pattern",
        "plugins",
        "marketplace-ref",
        "marketplace-origin",
        "sync-manifest",
        "repo-user-push",
        "repo-uncovered",
        "template-managed-by",
        "image-registries",
        "account-images",
        "agent-image",
        "github-installation-id",
        "github-pat-vs-app",
        "patch-author-allowlist",
        "review-author-allowlist",
        "restrict-slack-to-members",
        "runtime",
        "specialty",
      ].sort(),
    );
  });

  test("tools-pattern tip warns about unscoped Bash and web tools", () => {
    const summary = getHelpEntry("tools-pattern")?.summary ?? "";
    expect(summary).toContain("Unscoped Bash");
    expect(summary).toContain("WebSearch");
    expect(summary).toContain("WebFetch");
    expect(summary).toContain("scope");
  });

  test("every entry is well-formed", () => {
    for (const id of ids) {
      const entry = getHelpEntry(id);
      expect(entry).toBeDefined();
      expect(entry?.summary.length).toBeGreaterThan(0);
      expect(entry?.summary.length).toBeLessThanOrEqual(280);
      expect(entry?.anchor).toBe(id);
      expect(helpDocsHref(entry as NonNullable<typeof entry>)).toBe(
        `${ADMIN_DOCS_BASE_URL}admin-console-glossary#${id}`,
      );
    }
  });

  test("account copy matches the Account.status values and sweeper behaviour", () => {
    const status = getHelpEntry("account-status")?.summary ?? "";
    expect(status).toContain("active");
    expect(status).toContain("suspended");
    expect(status).toContain("trial has expired");
    expect(status).toContain("crons disabled");
    expect(status).not.toContain("in a trial");
    const expires = getHelpEntry("account-trial-expires")?.summary ?? "";
    expect(expires).toContain("trial_expired");
    expect(expires).toContain("extended or cleared");
    expect(expires).not.toContain("suspended");
    expect(expires).not.toContain("upgraded");
  });

  test("push badge copy describes the agent's bound GitHub user, not the viewer", () => {
    for (const id of ["badge-user-can-push", "badge-user-cannot-push"]) {
      const summary = getHelpEntry(id)?.summary ?? "";
      expect(summary).toContain("GitHub user bound to this agent");
      expect(summary).not.toContain("Your");
    }
    expect(getHelpEntry("badge-user-can-push")?.summary).toContain("can push");
    expect(getHelpEntry("badge-user-cannot-push")?.summary).toContain(
      "cannot push",
    );
  });

  test("unknown and prototype ids return undefined", () => {
    for (const id of ["nope", "__proto__", "constructor", "toString", ""]) {
      expect(getHelpEntry(id)).toBeUndefined();
      expect(renderHelpTip(id, "X")).toBe("");
    }
  });

  test("renderHelpTip renders popover id, link and align", () => {
    const html = renderHelpTip("runtime", "Runtime", "end");
    expect(html).toContain('id="help-runtime"');
    expect(html).toContain('aria-label="About Runtime"');
    expect(html).toContain("info-tip-end");
    expect(html).toContain(
      `href="${ADMIN_DOCS_BASE_URL}admin-console-glossary#runtime"`,
    );
  });

  test("template-managed-by warns only about badged items", () => {
    const summary = HELP_CATALOGUE["template-managed-by"].summary;
    expect(summary).toContain("an item with this badge");
    expect(summary).toContain("Items without the badge are not affected.");
  });
});

describe("help catalogue declaration emit", () => {
  const emitted = (() => {
    const outDir = mkdtempSync(path.join(tmpdir(), "help-decl-"));
    try {
      const proc = Bun.spawnSync(
        [
          path.resolve(import.meta.dir, "../../node_modules/.bin/tsc"),
          "--ignoreConfig",
          "--declaration",
          "--emitDeclarationOnly",
          "--skipLibCheck",
          "--strict",
          "--target",
          "ES2022",
          "--module",
          "ESNext",
          "--moduleResolution",
          "bundler",
          "--allowImportingTsExtensions",
          "--types",
          "",
          "--outDir",
          outDir,
          path.resolve(import.meta.dir, "admin-ui-help-catalogue.ts"),
        ],
        { stderr: "pipe", stdout: "pipe" },
      );
      if (proc.exitCode !== 0) {
        throw new Error(`tsc failed: ${proc.stdout.toString()}`);
      }
      return readFileSync(
        path.join(outDir, "admin-ui-help-catalogue.d.ts"),
        "utf8",
      );
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  })();

  test("emits a declaration", () => {
    expect(emitted).toContain("HELP_CATALOGUE");
  });

  test("contains no summary text", () => {
    for (const entry of Object.values(HELP_CATALOGUE)) {
      expect(emitted).not.toContain(entry.summary.slice(0, 30));
    }
  });

  test("keeps every id and anchor as a literal type", () => {
    for (const [id, entry] of Object.entries(HELP_CATALOGUE)) {
      expect(emitted).toMatch(new RegExp(`"?${id}"?: \\{`));
      expect(emitted).toContain(`anchor: "${entry.anchor}"`);
    }
  });
});
