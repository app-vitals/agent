/**
 * RUNTIME.md.template content regression guard — DPF-1.1
 *
 * Verifies the runtime-owned workspace file tells Slack-mediated agents not to
 * use AskUserQuestion and warns about background Agent dispatch. Relocated from
 * the former CLAUDE template content test when the template was layered (ARD-6.2).
 *
 * Content-assertion only: readFileSync, no I/O beyond local file reads.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The template sits beside this test, so this works in any repo layout.
const TEMPLATE_PATH = join(import.meta.dir, "RUNTIME.md.template");

function readTemplate(): string {
  return readFileSync(TEMPLATE_PATH, "utf8");
}

describe("RUNTIME.md.template — Slack AskUserQuestion note", () => {
  it("mentions AskUserQuestion", () => {
    expect(readTemplate()).toContain("AskUserQuestion");
  });

  it("instructs asking clarifying questions as plain text instead", () => {
    expect(readTemplate().toLowerCase()).toContain("plain text");
  });
});

describe("RUNTIME.md.template — Agent tool background-dispatch warning", () => {
  it("mentions run_in_background: false in the Waiting and Polling section", () => {
    expect(readTemplate()).toContain("run_in_background: false");
  });

  it("explains the Agent tool defaults to background dispatch", () => {
    expect(readTemplate()).toContain("run_in_background: true");
  });

  it("draws the parallel to ScheduleWakeup failure mode in the same section", () => {
    const template = readTemplate();
    // Extract just the Waiting and Polling section to ensure context
    const waitingSection = template.slice(
      template.indexOf("### Waiting and Polling"),
    );
    expect(waitingSection.toLowerCase()).toContain("schedulewakeup");
    expect(waitingSection.toLowerCase()).toContain("same");
  });

  it("instructs that cron-dispatched work needing results must pass run_in_background: false", () => {
    const template = readTemplate();
    expect(template.toLowerCase()).toContain("cron");
    expect(template).toContain("run_in_background: false");
  });

  it("clarifies that multiple foreground Agent calls still run concurrently", () => {
    expect(readTemplate().toLowerCase()).toContain("concurrently");
  });
});

describe("RUNTIME.md.template — leading sleep warning", () => {
  it("warns against starting a Bash command with sleep N; <check>", () => {
    const template = readTemplate();
    const section = template.slice(template.indexOf("### Waiting and Polling"));
    expect(section).toContain(
      "Never start a Bash command with `sleep N; <check>`",
    );
    expect(section).toContain("actions/runs");
    expect(section).toContain("head_sha");
    expect(section).not.toContain("--watch");
  });

  it("keeps the wait-loop code block followed directly by its continuing sentence", () => {
    expect(readTemplate()).toContain(
      "do sleep 30; done\n```\n\nor several sequential Bash calls within the same turn.",
    );
  });
});

describe("RUNTIME.md.template — Dev Tools scratch cleanup", () => {
  function devTools(): string {
    const template = readTemplate();
    const start = template.indexOf("### Dev Tools");
    expect(start).toBeGreaterThan(-1);
    return template.slice(start, template.indexOf("\n### ", start + 1));
  }

  it("says shell variables do not survive between Bash calls", () => {
    expect(devTools()).toContain(
      "Shell variables do not survive between Bash calls",
    );
  });

  it("warns that an rm on a command substitution rejects the whole call", () => {
    const section = devTools();
    expect(section).toContain("`rm -rf $(cat file)`");
    expect(section).toContain("command substitution");
    expect(section).toContain("rejects the whole Bash call");
  });

  it("tells agents to remove a literal scratch path in its own call", () => {
    const section = devTools();
    expect(section).toContain("`/tmp/<task-id>-tools`");
    expect(section).toContain("in its own Bash call");
  });
});

describe("RUNTIME.md.template — GitHub access", () => {
  it("teaches the placeholder override and never asks for SHIPWRIGHT_GH_OWNER", () => {
    const template = readTemplate();
    const start = template.indexOf("### GitHub Access");
    expect(start).toBeGreaterThan(-1);
    const section = template.slice(
      start,
      template.indexOf("\n### ", start + 1),
    );
    expect(section).toContain("GH_TOKEN=broker-managed:<org>");
    expect(section).toContain("gh");
    expect(section).toContain("git");
    expect(template).not.toContain("SHIPWRIGHT_GH_OWNER");
  });
});

describe("RUNTIME.md.template — Slack Style section", () => {
  function slackStyle(): string {
    const template = readTemplate();
    const start = template.indexOf("### Slack Style");
    expect(start).toBeGreaterThan(-1);
    return template.slice(start, template.indexOf("\n### ", start + 1));
  }

  it("states the ask-last rule", () => {
    const section = slackStyle();
    expect(section).toContain("Ask last");
    expect(section).toContain("LAST");
    expect(section.toLowerCase()).toContain("reply box");
  });

  it("states the one-screen cap, headline-first, bullet cap and one decision", () => {
    const section = slackStyle().toLowerCase();
    expect(section).toContain("one phone screen");
    expect(section).toContain("headline");
    expect(section).toContain("at most 3 bullets");
    expect(section).toContain("one decision per message");
    expect(section).toContain("drill-down");
  });

  it("includes the message-types table", () => {
    const section = slackStyle();
    expect(section).toContain("| Message type |");
    expect(section).toContain("Chat / ask");
    expect(section).toContain("Decision needing a human");
    expect(section).toContain("PR bodies, review posts, comment replies");
    expect(section).toContain("Cron / status");
  });

  it("exempts artifacts from the length cap", () => {
    expect(slackStyle()).toContain("stay full-length");
  });
});

describe("RUNTIME.md.template — sender email in message prefix (ACM-8.2)", () => {
  function messageFormat(): string {
    const template = readTemplate();
    const start = template.indexOf("### Message Format");
    expect(start).toBeGreaterThan(-1);
    return template.slice(start, template.indexOf("\n### ", start + 1));
  }

  it("documents the [Name <email>]: prefix form", () => {
    expect(messageFormat()).toContain("[Name <email>]: ");
  });

  it("states the email identifies the requester of that message", () => {
    expect(messageFormat().toLowerCase()).toContain("requester");
  });

  it("forbids writing the email into repo files, branch names or PR text", () => {
    const section = messageFormat().toLowerCase();
    expect(section).toContain("must not");
    expect(section).toContain("repo files");
    expect(section).toContain("branch names");
    expect(section).toContain("pr text");
  });
});

describe("RUNTIME.md.template — Signed Commits section", () => {
  const section = (): string => {
    const t = readTemplate();
    const start = t.indexOf("### Signed Commits");
    expect(start).toBeGreaterThan(-1);
    const end = t.indexOf("\n### ", start + 1);
    return t.slice(start, end === -1 ? undefined : end);
  };

  it("names the flag and says force pushes are refused", () => {
    expect(section()).toContain("SHIPWRIGHT_SIGNED_COMMITS=1");
    expect(section()).toContain("--force-with-lease");
  });

  it("tells agents to merge the base branch instead of rebasing", () => {
    expect(section()).toContain("git merge origin/main");
  });

  it("gives the API force-update route and warns against the unsigned bypass", () => {
    expect(section()).toContain("git/refs/heads/<branch>");
    expect(section()).toContain("SHIPWRIGHT_SIGNED_COMMITS=off");
  });
});

describe("RUNTIME.md.template — generated from neutral core plus claude fragment", () => {
  const fragment = readFileSync(
    join(
      import.meta.dir,
      "../../plugin-src/fragments/claude/waiting-and-polling.md",
    ),
    "utf8",
  );

  it("takes the Waiting and Polling section verbatim from the claude fragment", () => {
    expect(fragment.startsWith("### Waiting and Polling\n")).toBe(true);
    expect(readTemplate().endsWith(`\n\n${fragment}`)).toBe(true);
  });

  it("keeps the section out of the neutral core", () => {
    const core = readFileSync(
      join(import.meta.dir, "../../plugin-src/workspace/RUNTIME.md.template"),
      "utf8",
    );
    expect(core).not.toContain("### Waiting and Polling");
    expect(core).toContain("{% include waiting-and-polling %}");
  });
});
