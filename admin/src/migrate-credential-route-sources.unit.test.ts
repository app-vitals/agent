/**
 * admin/src/migrate-credential-route-sources.unit.test.ts
 * Pure parts of the route source migration: argument handling, planning,
 * exit code and the report (counts, agent ids and key names only).
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  formatRouteMigrationReport,
  parseRouteMigrationArgs,
  planAgentRoutes,
  ROUTE_MIGRATION_USAGE,
  ROUTE_ROLLBACK_WARNING,
  type RouteMigrationReport,
  RouteMigrationUsageError,
  type RouteRow,
  routeMigrationExitCode,
  runRouteMigrationCli,
} from "./migrate-credential-route-sources.ts";

const route = (
  id: string,
  sourceKind: string,
  sourceRef: string | null,
): RouteRow => ({
  id,
  agentId: "a1",
  sourceKind,
  sourceRef,
  literalEncrypted: null,
});
const env = (key: string, value: string | null, enabled = true) => ({
  agentId: "a1",
  key,
  value,
  enabled,
});

describe("parseRouteMigrationArgs", () => {
  it("defaults to a dry run", () => {
    expect(parseRouteMigrationArgs([])).toEqual({
      mode: "migrate",
      write: false,
      clear: false,
      agentId: undefined,
      help: false,
    });
  });

  it("reads --apply, --clear, --rollback and --agent", () => {
    expect(parseRouteMigrationArgs(["--apply"]).write).toBe(true);
    expect(parseRouteMigrationArgs(["--apply", "--clear"])).toMatchObject({
      write: true,
      clear: true,
    });
    expect(parseRouteMigrationArgs(["--rollback", "--apply"])).toMatchObject({
      mode: "rollback",
      write: true,
    });
    expect(parseRouteMigrationArgs(["--agent", "a1"]).agentId).toBe("a1");
  });

  it("rejects unknown options without echoing them, and --clear with --rollback", () => {
    try {
      parseRouteMigrationArgs(["--sprocket=sk-secret"]);
      throw new Error("expected a usage error");
    } catch (err) {
      expect(err).toBeInstanceOf(RouteMigrationUsageError);
      expect((err as Error).message).not.toContain("sk-secret");
    }
    expect(() => parseRouteMigrationArgs(["--rollback", "--clear"])).toThrow(
      RouteMigrationUsageError,
    );
  });
});

describe("planAgentRoutes platform sources", () => {
  it("converts allowlisted agent-env keys, with or without an env value", () => {
    const plan = planAgentRoutes(
      [
        route("r1", "agent-env", "SLACK_BOT_TOKEN"),
        route("r2", "agent-env", "GROQ_API_KEY"),
        route("r3", "agent-env", "SLACK_APP_TOKEN"),
      ],
      [env("SLACK_BOT_TOKEN", "v")],
      new Map(),
      "migrate",
      true,
    );
    expect([...plan.convert]).toEqual([
      ["r1", "slack-bot"],
      ["r2", "groq"],
    ]);
    expect(plan.migrate.size).toBe(0);
    expect(plan.unresolvable).toBe(1);
    expect(plan.clear).toEqual([]);
  });

  it("rollback reverts platform routes to agent-env:KEY", () => {
    const plan = planAgentRoutes(
      [
        route("r1", "platform", "elevenlabs"),
        route("r2", "platform", "nope"),
        route("r3", "platform", "groq"),
      ],
      [env("ELEVENLABS_API_KEY", "v")],
      new Map(),
      "rollback",
      false,
    );
    // r3 has no env key in the bundle (user-created): left on platform.
    expect([...plan.revert]).toEqual([["r1", "ELEVENLABS_API_KEY"]]);
  });
});

describe("planAgentRoutes", () => {
  it("migrates routes whose env var is set and counts the rest as unresolvable", () => {
    const plan = planAgentRoutes(
      [
        route("r1", "agent-env", "K1"),
        route("r2", "agent-env", "MISSING"),
        route("r3", "github-app", null),
      ],
      [env("K1", "v1")],
      new Map(),
      "migrate",
      false,
    );
    expect([...plan.migrate]).toEqual([["r1", "K1"]]);
    expect(plan.unresolvable).toBe(1);
    expect(plan.clear).toEqual([]);
  });

  it("skips a route whose env var is disabled and does not clear it", () => {
    const plan = planAgentRoutes(
      [route("r1", "agent-env", "K1")],
      [env("K1", "v1", false)],
      new Map(),
      "migrate",
      true,
    );
    expect(plan.migrate.size).toBe(0);
    expect(plan.unresolvable).toBe(1);
    expect(plan.clear).toEqual([]);
  });

  it("clears a key only when every route naming it is migrated", () => {
    const routes = [
      route("r1", "agent-env", "K1"),
      route("r2", "agent-env", "K1"),
      route("r3", "agent-env", "K2"),
      route("r4", "agent-env", "K2"),
    ];
    const plan = planAgentRoutes(
      routes,
      [env("K1", "v1"), env("K2", "v2"), env("K3", "v3")],
      new Map(),
      "migrate",
      true,
    );
    expect(plan.clear).toEqual(["K1", "K2"]);
    const partial = planAgentRoutes(
      [route("r1", "agent-env", "K1"), route("r2", "agent-env", "K1")],
      [env("K1", null)],
      new Map(),
      "migrate",
      true,
    );
    expect(partial.clear).toEqual([]);
  });

  it("clears the key of an already migrated route when asked", () => {
    const plan = planAgentRoutes(
      [route("r1", "literal", "K1")],
      [env("K1", "v1")],
      new Map([["r1", "v1"]]),
      "migrate",
      true,
    );
    expect(plan.clear).toEqual(["K1"]);
  });

  it("never clears a platform token var the generated routes read", () => {
    const plan = planAgentRoutes(
      [
        route("r1", "agent-env", "SHIPWRIGHT_TASK_STORE_TOKEN"),
        route("r2", "agent-env", "SHIPWRIGHT_AGENT_TOOLS_API_KEY"),
        route("r3", "literal", "SHIPWRIGHT_CHAT_SERVICE_TOKEN"),
        route("r4", "agent-env", "K1"),
      ],
      [
        env("SHIPWRIGHT_TASK_STORE_TOKEN", "v1"),
        env("SHIPWRIGHT_AGENT_TOOLS_API_KEY", "v2"),
        env("SHIPWRIGHT_CHAT_SERVICE_TOKEN", "v3"),
        env("K1", "v4"),
      ],
      new Map([["r3", "v3"]]),
      "migrate",
      true,
    );
    expect(plan.migrate.size).toBe(3);
    expect(plan.clear).toEqual(["K1"]);
  });

  it("rollback restores marked literals only and refuses a conflicting key", () => {
    const literals = new Map([
      ["r1", "v1"],
      ["r2", "v2"],
      ["r3", "other"],
    ]);
    const plan = planAgentRoutes(
      [
        route("r1", "literal", "K1"),
        route("r2", "literal", null),
        route("r3", "agent-env", "K9"),
      ],
      [],
      literals,
      "rollback",
      false,
    );
    expect([...plan.restore]).toEqual([["r1", "K1"]]);
    expect([...plan.restoreValues]).toEqual([["K1", "v1"]]);
    const conflict = planAgentRoutes(
      [route("r1", "literal", "K1"), route("r2", "literal", "K1")],
      [],
      new Map([
        ["r1", "v1"],
        ["r2", "v2"],
      ]),
      "rollback",
      false,
    );
    expect(conflict.restore.size).toBe(0);
    expect(conflict.unresolvable).toBe(2);
  });
});

describe("clear mode without the removed credential source parser", () => {
  it("does not import the route service parser or the source prefix helpers", async () => {
    const src = await Bun.file(
      new URL("./migrate-credential-route-sources.ts", import.meta.url),
    ).text();
    expect(src).not.toContain("agent-credential-routes");
    expect(src).not.toContain("parseCredentialSource");
    expect(src).not.toContain("AGENT_ENV_SOURCE_PREFIX");
    expect(src).not.toContain("credentialSourceTokenVar");
  });

  it("plans --clear for stored legacy-kind rows read straight from the DB", () => {
    const plan = planAgentRoutes(
      [route("r1", "agent-env", "K1"), route("r2", "agent-env", "K2")],
      [env("K1", "v1"), env("K2", "v2")],
      new Map(),
      "migrate",
      true,
    );
    expect(plan.migrate.size).toBe(2);
    expect(plan.clear).toEqual(["K1", "K2"]);
  });
});

describe("report", () => {
  const plan = planAgentRoutes(
    [route("r1", "agent-env", "K1")],
    [env("K1", "super-secret")],
    new Map(),
    "migrate",
    true,
  );
  const base: RouteMigrationReport = {
    mode: "migrate",
    write: false,
    clear: true,
    plans: new Map([["a1", plan]]),
    undecryptable: [],
    routesWritten: 0,
    envsCleared: 0,
    envsRestored: 0,
    failedAgents: [],
  };

  it("prints counts and agent ids, never a value", () => {
    const text = formatRouteMigrationReport(base);
    expect(text).toContain("DRY RUN");
    expect(text).toContain("to switch: 1 route(s) for 1 agent(s): a1");
    expect(text).not.toContain("super-secret");
    expect(routeMigrationExitCode(base)).toBe(0);
  });

  it("notes that the env var stays unmasked until --clear", () => {
    const note = "unmasked until --clear";
    expect(formatRouteMigrationReport({ ...base, clear: false })).toContain(
      note,
    );
    expect(formatRouteMigrationReport(base)).not.toContain(note);
  });

  it("exits 1 when an agent failed", () => {
    expect(routeMigrationExitCode({ ...base, failedAgents: ["a1"] })).toBe(1);
  });
});

describe("runRouteMigrationCli", () => {
  it("prints usage for --help and refuses without a valid key", async () => {
    const out: string[] = [];
    expect(
      await runRouteMigrationCli(["--help"], { stdout: (l) => out.push(l) }),
    ).toBe(0);
    expect(out.join("\n")).toContain("Usage:");
    const errs: string[] = [];
    expect(
      await runRouteMigrationCli(["--apply"], {
        keyHex: "short",
        stderr: (l) => errs.push(l),
      }),
    ).toBe(2);
    expect(
      await runRouteMigrationCli(["--bogus"], { stderr: (l) => errs.push(l) }),
    ).toBe(2);
  });

  it("warns on --rollback --apply that agent-env routes are no longer served", async () => {
    const db = {
      agentCredentialRoute: {
        findMany: () => Promise.reject(new Error("stop")),
      },
    } as unknown as PrismaClient;
    const run = async (argv: string[]) => {
      const errs: string[] = [];
      await runRouteMigrationCli(argv, {
        db,
        keyHex: `${"0".repeat(63)}1`,
        stdout: () => {},
        stderr: (l) => errs.push(l),
      });
      return errs;
    };
    expect(await run(["--rollback", "--apply"])).toContain(
      ROUTE_ROLLBACK_WARNING,
    );
    expect(await run(["--rollback"])).not.toContain(ROUTE_ROLLBACK_WARNING);
    expect(await run(["--apply"])).not.toContain(ROUTE_ROLLBACK_WARNING);
    expect(ROUTE_MIGRATION_USAGE).toContain(
      "--rollback --apply only makes sense",
    );
  });

  it("exits 3 on an unexpected error without printing its message", async () => {
    const lines: string[] = [];
    const db = {
      agentCredentialRoute: {
        findMany: () => Promise.reject(new Error("leak tok-secret-x")),
      },
    } as unknown as PrismaClient;
    expect(
      await runRouteMigrationCli(["--apply"], {
        db,
        keyHex: `${"0".repeat(63)}1`,
        stdout: (l) => lines.push(l),
        stderr: (l) => lines.push(l),
      }),
    ).toBe(3);
    expect(lines.join("\n")).toContain("unexpected failure");
    expect(lines.join("\n")).not.toContain("tok-secret-x");
  });
});
