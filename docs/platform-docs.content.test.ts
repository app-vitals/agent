/**
 * docs/platform-docs.content.test.ts
 *
 * Content-layer tests for the platform halves of the docs split out of the
 * shipwright repo: docs/agent-key-files.md (an index plus one file per topic,
 * docs/agent-key-files-<topic>.md) and docs/configuration-agent.md (an index)
 * with its per-topic docs/configuration-agent-*.md files.
 * Pure file reads, no I/O boundary beyond the repo checkout.
 *
 * Acceptance criteria covered:
 *   1. Every path in the first column of the key-files tables exists in this
 *      repo.
 *   2. The docs mention neither the removed owner hint (SHIPWRIGHT_GH_OWNER)
 *      nor the nonexistent resolve-gh-owner.ts.
 *   3. The configuration docs list each platform var once and no coding-only
 *      var (those stay in the shipwright repo's configuration-agent.md).
 *   4. The key-files index links each topic file, and the index and every topic
 *      file stay under the 200-line docs threshold.
 *   5. configuration-agent.md is a short index that links to the per-topic docs
 *      and keeps the section anchors; every one of these docs is under 200
 *      lines.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DOC_FILES } from "../scripts/check-config-docs.ts";

const DOCS_DIR = import.meta.dir;
const REPO_ROOT = join(DOCS_DIR, "..");

const KEY_FILES_INDEX = "agent-key-files.md";
const KEY_FILES_TOPICS = [
  "agent-key-files-admin.md",
  "agent-key-files-runtime.md",
  "agent-key-files-lib.md",
  "agent-key-files-database.md",
];
const keyFileDocs = [KEY_FILES_INDEX, ...KEY_FILES_TOPICS].map((name) => ({
  name,
  markdown: readFileSync(join(DOCS_DIR, name), "utf-8"),
}));
const keyFilesIndex = keyFileDocs[0]?.markdown ?? "";
const keyFiles = keyFileDocs.map((doc) => doc.markdown).join("\n");
const CONFIG_INDEX = "configuration-agent.md";

/** Per-topic docs and the sections each one holds, in the index's order. */
const CONFIG_SECTIONS: Record<string, string> = {
  "Per-agent fields": "configuration-agent-core.md#per-agent-fields",
  "Claude / Anthropic": "configuration-agent-core.md#claude--anthropic",
  Slack: "configuration-agent-integrations.md#slack",
  GitHub: "configuration-agent-integrations.md#github",
  Platform: "configuration-agent-platform.md#platform",
  Server: "configuration-agent-platform.md#server",
  "Admin and chat services":
    "configuration-agent-services.md#admin-and-chat-services",
  "Agent provisioning (admin service)":
    "configuration-agent-services.md#agent-provisioning-admin-service",
  "Workspace and tooling":
    "configuration-agent-platform.md#workspace-and-tooling",
  Voice: "configuration-agent-integrations.md#voice",
  "Stored Slack App Configuration Token":
    "configuration-agent-integrations.md#stored-slack-app-configuration-token",
  "Dev-only": "configuration-agent-platform.md#dev-only",
};

function readDoc(name: string): string {
  return readFileSync(join(DOCS_DIR, name), "utf-8");
}

/** First-column backticked cells of every markdown table row. */
function firstColumnCells(markdown: string): string[] {
  const cells: string[] = [];
  for (const line of markdown.split("\n")) {
    const match = /^\| `([^`]+)` \|/.exec(line);
    if (match?.[1]) cells.push(match[1]);
  }
  return cells;
}

/**
 * Env vars and per-agent fields that only coding-specialty code reads. They are
 * documented in the shipwright repo's configuration-agent.md and must not
 * appear in this repo's platform doc. (`<PHASE>` is a literal placeholder.)
 */
const CODING_ONLY_NAMES = [
  // per-agent policy fields owned by the coding extension
  "reviewAuthorAllowlist",
  "patchAuthorAllowlist",
  "autoPostReviews",
  "allowSelfReview",
  "minConfidence",
  "maxFindings",
  "reviewOnRequest",
  "reviewRetentionDays",
  // loop orchestrator / reconciler / census
  "SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED",
  "SHIPWRIGHT_AGENT_PR_CENSUS_ENABLED",
  "SHIPWRIGHT_AGENT_PR_CENSUS_INTERVAL_MS",
  "SHIPWRIGHT_RECONCILER_DELAY_MS",
  "SHIPWRIGHT_RECONCILER_UPDATED_SINCE_WINDOW_MS",
  "SHIPWRIGHT_RECONCILER_PR_OPEN_TASK_BATCH_SIZE",
  "SHIPWRIGHT_RECONCILER_SCOPE_DEGRADED_RETRY_DELAY_MS",
  "SHIPWRIGHT_LOOP_EMPTY_BACKOFF_MS",
  "SHIPWRIGHT_LOOP_EMPTY_BACKOFF_ATTEMPTS",
  "SHIPWRIGHT_LOOP_<PHASE>_ALT_COMMAND",
  "SHIPWRIGHT_LOOP_<PHASE>_ALT_SHARE",
  // task store / metrics / MCP services (the chat service now lives in this repo)
  "DATABASE_URL_SHIPWRIGHT_TASK_STORE",
  "SHIPWRIGHT_TASK_STORE_URL",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
  "SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS",
  "SHIPWRIGHT_TASK_STORE_AGENTS_URL",
  "SHIPWRIGHT_TASK_STORE_AGENTS_API_KEY",
  "SHIPWRIGHT_TASK_STORE_SESSION_ARCHIVE_AFTER_DAYS",
  "SHIPWRIGHT_TASK_STORE_WEBHOOK_URL",
  "SHIPWRIGHT_TASK_STORE_WEBHOOK_TOKEN",
  "SHIPWRIGHT_TASK_STORE_WEBHOOK_SIGNING_SECRET",
  "SHIPWRIGHT_TASK_STORE_WEBHOOK_TIMEOUT_MS",
  "SHIPWRIGHT_TASK_STORE_POOL_HOLD_THRESHOLD_MS",
  "SHIPWRIGHT_TASK_STORE_POOL_MONITOR_INTERVAL_MS",
  "SHIPWRIGHT_MCP_SERVER_TOKEN",
  "METRICS_ADMIN_APP_URL",
  "METRICS_DASHBOARD_DEV_AUTH",
  "TASK_STORE_SEED_ADMIN_TOKEN",
  // dev-only HITL tooling
  "SHIPWRIGHT_HITL_HOME",
  "SHIPWRIGHT_HITL_HOST",
  "SHIPWRIGHT_HITL_REPOS",
  "SHIPWRIGHT_HITL_AUTHORS",
  "SHIPWRIGHT_HITL_POLL_INTERVAL",
  "SHIPWRIGHT_HITL_LOG_FILE",
  "XDG_DATA_HOME",
];

function mentions(markdown: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(
    markdown,
  );
}

describe("docs/agent-key-files.md", () => {
  const paths = firstColumnCells(keyFiles);

  it("links each topic file from the index", () => {
    const unlinked = KEY_FILES_TOPICS.filter(
      (name) => !keyFilesIndex.includes(`](./${name})`),
    );
    expect(unlinked).toEqual([]);
  });

  it("keeps the index and each topic file under 200 lines", () => {
    const tooLong = keyFileDocs
      .filter((doc) => doc.markdown.trimEnd().split("\n").length >= 200)
      .map((doc) => doc.name);
    expect(tooLong).toEqual([]);
  });

  it("has key-file rows", () => {
    expect(paths.length).toBeGreaterThan(50);
  });

  it("lists each path once", () => {
    const duplicates = paths.filter((p, i) => paths.indexOf(p) !== i);
    expect(duplicates).toEqual([]);
  });

  it("only lists paths that exist in this repo", () => {
    const missing = paths.filter((p) => !existsSync(join(REPO_ROOT, p)));
    expect(missing).toEqual([]);
  });

  it("does not mention the nonexistent resolve-gh-owner.ts", () => {
    expect(keyFiles).not.toContain("resolve-gh-owner");
  });

  it("does not document the removed owner hint", () => {
    expect(keyFiles).not.toContain("SHIPWRIGHT_GH_OWNER");
  });

  it("names no agent/src/ or coding-module paths", () => {
    expect(keyFiles).not.toContain("agent/src/");
    expect(keyFiles).not.toContain("admin/src/coding/");
    expect(keyFiles).not.toContain("plugins/shipwright");
  });
});

describe("docs/configuration-agent*.md", () => {
  const union = () => CONFIG_DOC_FILES.map(readDoc).join("\n");

  it("has config rows", () => {
    expect(firstColumnCells(union()).length).toBeGreaterThan(50);
  });

  it("lists each variable once across all the docs", () => {
    const names = firstColumnCells(union());
    const duplicates = names.filter((n, i) => names.indexOf(n) !== i);
    expect(duplicates).toEqual([]);
  });

  it("lists no coding-only variables", () => {
    const configuration = union();
    const leaked = CODING_ONLY_NAMES.filter((n) => mentions(configuration, n));
    expect(leaked).toEqual([]);
  });

  for (const doc of CONFIG_DOC_FILES) {
    it(`${doc} is under 200 lines`, () => {
      expect(readDoc(doc).trimEnd().split("\n").length).toBeLessThan(200);
    });
  }

  it("keeps every section heading in the index, each linking to its doc", () => {
    const sections = readDoc(CONFIG_INDEX)
      .split(/^### /m)
      .slice(1)
      .map((block) => {
        const [heading = "", ...body] = block.trim().split("\n");
        const links = [...body.join("\n").matchAll(/\]\(([^)]+)\)/g)];
        return [heading, links.map((m) => m[1]).join(" ")];
      });
    expect(sections).toEqual(Object.entries(CONFIG_SECTIONS));
  });

  it("holds each section in the doc the index links to", () => {
    const missing = Object.entries(CONFIG_SECTIONS).filter(
      ([heading, link]) => {
        const [doc = ""] = link.split("#");
        return !readDoc(doc).split("\n").includes(`## ${heading}`);
      },
    );
    expect(missing).toEqual([]);
  });
});

describe("docs/agent-runtime-codex.md", () => {
  it("documents the plugin lifecycle", () => {
    const codexRuntime = readFileSync(
      join(DOCS_DIR, "agent-runtime-codex.md"),
      "utf-8",
    );
    expect(codexRuntime).toContain("## Plugin lifecycle");
  });
});
