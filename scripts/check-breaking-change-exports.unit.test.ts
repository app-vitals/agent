import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
  type ChildOutcome,
  Diagnostics,
  boundedTail,
  childTimeoutMs,
  describeSpawn,
  MAX_CAPTURE_BYTES,
} from "./check-breaking-change-diag.ts";
import {
  BREAK_CHECK_PACKAGE,
  type ExportsDeps,
  type SideSurface,
  SCHEMA_ACKNOWLEDGED_CHANGES,
  breakCheckConfig,
  classifyExportedTs,
  declarationClosure,
  declarationTarget,
  isExportedSurfaceInput,
  isIgnorableUnderExportDirs,
  makeLinkIntoCheckout,
  planSubpaths,
  GENERATED_EXCLUSION_REASON,
  GENERATED_SUBPATHS,
  NON_TS_EXCLUSION_REASON,
  removedSchemaExports,
  reportSaysBreaking,
  schemaExportNames,
  scrubbedBreakCheckEnv,
  selectAffectedSubpaths,
  workspacePaths,
} from "./check-breaking-change-exports.ts";

const tmp: string[] = [];
const scratchRoot = () => {
  const d = mkdtempSync(join(tmpdir(), "bc-unit-"));
  tmp.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("pin", () => {
  test("break-check is pinned exactly at 0.6.0", () => {
    expect(BREAK_CHECK_PACKAGE).toBe("@clerk/break-check@0.6.0");
    expect(BREAK_CHECK_PACKAGE).not.toMatch(/[\^~*]|latest/);
  });
});

describe("which changed files feed the classifier", () => {
  test("non-test .ts under lib, runtime and admin/src, and the manifests", () => {
    for (const f of [
      "lib/http.ts",
      "runtime/claude.ts",
      "runtime/sub/dir/x.ts",
      "admin/src/agents.ts",
      "lib/package.json",
      "runtime/package.json",
      "admin/package.json",
    ]) {
      expect(isExportedSurfaceInput(f)).toBe(true);
    }
  });
  test("tests, fixtures, declarations and other files do not", () => {
    for (const f of [
      "lib/http.unit.test.ts",
      "runtime/x.integration.test.ts",
      "runtime/x.smoke.test.ts",
      "admin/src/x.test.ts",
      "runtime/fixtures/a.fixtures.ts",
      "lib/test-support/a.ts",
      "lib/types.d.ts",
      "runtime/Dockerfile",
      "lib/web/app.js",
      "chat/src/x.ts",
      "admin/e2e/a.ts",
      "scripts/a.ts",
    ]) {
      expect(isExportedSurfaceInput(f)).toBe(false);
    }
  });
  test("the generated lib/admin-types.ts is not an input and is ignorable", () => {
    expect(isExportedSurfaceInput("lib/admin-types.ts")).toBe(false);
    expect(isIgnorableUnderExportDirs("lib/admin-types.ts")).toBe(true);
    expect(isExportedSurfaceInput("lib/package.json")).toBe(true);
  });
  test("only tests, fixtures, test-support and .d.ts beneath the source dirs are ignorable", () => {
    for (const f of [
      "lib/http.unit.test.ts",
      "runtime/x.integration.test.ts",
      "admin/src/x.test.ts",
      "runtime/fixtures/a.fixtures.ts",
      "runtime/fixtures/chat-service/threads.json",
      "admin/src/fixtures/k8s-cassette.json",
      "lib/test-support/a.ts",
      "lib/types.d.ts",
    ]) {
      expect(isIgnorableUnderExportDirs(f)).toBe(true);
    }
    // Non-test files there stay contract changes (unclassified: need pairing).
    for (const f of [
      "runtime/Dockerfile",
      "admin/src/theme-tokens.json",
      "admin/src/brand-tokens.json",
      "lib/web/app.js",
      "runtime/workspace/nested/x.template",
      "runtime/workspace/RUNTIME.md.template",
    ]) {
      expect(isIgnorableUnderExportDirs(f)).toBe(false);
    }
    expect(isIgnorableUnderExportDirs("lib/http.ts")).toBe(false);
    expect(isIgnorableUnderExportDirs("admin/openapi.json")).toBe(false);
    expect(isIgnorableUnderExportDirs("admin/prisma/schema/a.prisma")).toBe(
      false,
    );
  });
});

describe("planSubpaths", () => {
  test("keeps .ts entries, expands the wildcard, excludes non-TS with a reason", () => {
    const plan = planSubpaths(
      {
        ".": "./src/server.ts",
        "./main": "./src/main.ts",
        "./tokens.json": "./src/tokens.json",
        "./*": "./src/*.ts",
        "./prisma/client/*": "./prisma/client/*",
        "./package.json": "./package.json",
      },
      () => [
        "main.ts",
        "agents.ts",
        "agents.unit.test.ts",
        "x.fixtures.ts",
        "types.d.ts",
        "tokens.json",
      ],
    );
    expect(plan.entries).toEqual({
      ".": "./src/server.ts",
      "./main": "./src/main.ts",
      "./agents": "./src/agents.ts",
    });
    expect(Object.keys(plan.excluded).sort()).toEqual([
      "./package.json",
      "./prisma/client/*",
      "./tokens.json",
    ]);
    for (const reason of Object.values(plan.excluded)) {
      expect(reason).toContain("non-TypeScript export");
    }
  });
  test("declarationTarget maps .ts to .d.ts", () => {
    expect(declarationTarget("./src/a.ts")).toBe("./src/a.d.ts");
  });
});

describe("scrubbedBreakCheckEnv", () => {
  test("drops Anthropic, break-check and secret variables, keeps the basics", () => {
    const out = scrubbedBreakCheckEnv({
      PATH: "/bin",
      HOME: "/h",
      ANTHROPIC_API_KEY: "k",
      ANTHROPIC_AUTH_TOKEN: "k",
      BREAK_CHECK_ANTHROPIC_API_KEY: "k",
      BREAK_CHECK_AI_MODEL: "m",
      SHIPWRIGHT_TASK_STORE_TOKEN: "t",
      DOWNSTREAM_CONSUMERS_KEY: "k",
      npm_config_registry: "https://r",
      "npm_config_//r/:_authToken": "x",
      UNRELATED: "1",
    });
    expect(out).toEqual({
      PATH: "/bin",
      HOME: "/h",
      npm_config_registry: "https://r",
    });
  });
});

describe("reportSaysBreaking", () => {
  test("reads hasBreakingChanges; unreadable or absent is not breaking", () => {
    const dir = scratchRoot();
    const f = join(dir, "r.json");
    writeFileSync(f, JSON.stringify({ hasBreakingChanges: true }));
    expect(reportSaysBreaking(f)).toBe(true);
    writeFileSync(f, JSON.stringify({ hasBreakingChanges: false }));
    expect(reportSaysBreaking(f)).toBe(false);
    writeFileSync(f, "not json");
    expect(reportSaysBreaking(f)).toBe(false);
    expect(reportSaysBreaking(join(dir, "missing.json"))).toBe(false);
  });
});

describe("declaration graph and affected-subpath selection", () => {
  const side = (
    decls: Record<string, string>,
    entries: SideSurface["entries"] = {
      lib: { "./a": "./a.ts", "./b": "./b.ts", "./c": "./c.ts" },
      runtime: { "./r": "./r.ts" },
      admin: {},
    },
  ): SideSurface => ({ entries, decls: new Map(Object.entries(decls)) });
  // Built at runtime so the import-boundary scanner does not read fixtures as imports.
  const importB = (spec: string) => `import type { B } from "${spec}";`;
  const decls = {
    "lib/a.d.ts": `${importB("./b.ts")}\nexport declare const a: B;`,
    "lib/b.d.ts": "export type B = string;",
    "lib/c.d.ts": "export declare const c: number;",
    "runtime/r.d.ts": `${importB("@app-vitals/agent-lib/b")}\nexport declare const r: B;`,
  };

  test("closure follows relative and workspace specifiers, ignores third-party", () => {
    const s = side({
      ...decls,
      "lib/c.d.ts": 'import "hono";\nexport declare const c: number;',
    });
    expect([...declarationClosure("runtime/r.d.ts", s)].sort()).toEqual([
      "lib/b.d.ts",
      "runtime/r.d.ts",
    ]);
    expect([...declarationClosure("lib/c.d.ts", s)]).toEqual(["lib/c.d.ts"]);
  });
  test("identical declarations select nothing", () => {
    expect(selectAffectedSubpaths(side(decls), side(decls))).toEqual({
      lib: [],
      runtime: [],
      admin: [],
    });
  });
  test("a changed file selects its subpath and every dependent, across packages", () => {
    const head = side({ ...decls, "lib/b.d.ts": "export type B = number;" });
    expect(selectAffectedSubpaths(side(decls), head)).toEqual({
      lib: ["./a", "./b"],
      runtime: ["./r"],
      admin: [],
    });
  });
  test("added, removed and retargeted subpaths are selected", () => {
    const head = side(decls, {
      lib: { "./a": "./a.ts", "./b": "./other.ts", "./d": "./d.ts" },
      runtime: { "./r": "./r.ts" },
      admin: {},
    });
    const picked = selectAffectedSubpaths(side(decls), {
      ...head,
      decls: new Map([...head.decls, ["lib/d.d.ts", "export {}"]]),
    });
    expect(picked.lib).toEqual(["./b", "./c", "./d"]);
  });
  test("all: true selects every subpath", () => {
    expect(
      selectAffectedSubpaths(side(decls), side(decls), { all: true }),
    ).toEqual({
      lib: ["./a", "./b", "./c"],
      runtime: ["./r"],
      admin: [],
    });
  });
});

describe("classifyExportedTs with injected tools", () => {
  type Calls = {
    bc: { args: string[]; env: Record<string, string>; cwd: string }[];
    emits: number;
  };

  /** Fake sources for one side: each package exports `./x` (plus the given extras). */
  const fakeDeps = (o: {
    declOf?: (side: "base" | "head", file: string) => string;
    emitStatus?: (n: number) => number;
    emitError?: boolean;
    bc?: (args: string[], cwd: string) => ChildOutcome & { report?: unknown };
    emitOutcome?: ChildOutcome;
    env?: Record<string, string | undefined>;
    checkout?: (rev: string) => void;
    extraLibExport?: string;
  }) => {
    const calls: Calls = { bc: [], emits: 0 };
    const deps: ExportsDeps = {
      tmpRoot: scratchRoot(),
      env: o.env ?? { PATH: "/bin" },
      checkout: (rev, dest) => {
        o.checkout?.(rev);
        for (const dir of ["lib", "runtime", "admin"]) {
          const src = dir === "admin" ? "src" : ".";
          const exp: Record<string, string> = {
            "./x": `./${src === "." ? "" : "src/"}x.ts`,
          };
          if (dir === "lib" && o.extraLibExport)
            exp[o.extraLibExport] = "./extra.ts";
          mkdirSync(join(dest, dir, src), { recursive: true });
          writeFileSync(
            join(dest, dir, "package.json"),
            JSON.stringify({
              name: `p-${dir}`,
              version: "1.2.3",
              exports: exp,
            }),
          );
        }
      },
      emit: (tsconfigPath) => {
        calls.emits++;
        if (o.emitOutcome) return o.emitOutcome;
        if (o.emitError) return { status: null, error: true };
        const status = o.emitStatus?.(calls.emits) ?? 0;
        if (status !== 0) return { status };
        const cfg = JSON.parse(readFileSync(tsconfigPath, "utf8"));
        const side = tsconfigPath.includes("base-") ? "base" : "head";
        for (const f of cfg.files as string[]) {
          const rel = relative(cfg.compilerOptions.rootDir, f).replace(
            /\.ts$/,
            ".d.ts",
          );
          const out = join(cfg.compilerOptions.outDir, rel);
          mkdirSync(dirname(out), { recursive: true });
          writeFileSync(
            out,
            o.declOf?.(side, rel) ??
              `export declare const v: ${side === "base" ? "1" : "2"};`,
          );
        }
        return { status: 0 };
      },
      breakCheck: (args, cwd, env) => {
        calls.bc.push({ args, env, cwd });
        const r = o.bc?.(args, cwd) ?? { status: 0 };
        if (r.report !== undefined) {
          const out = args[args.indexOf("--output") + 1] as string;
          if (args[0] === "detect")
            writeFileSync(out, JSON.stringify(r.report));
        }
        const { report: _report, ...outcome } = r;
        return outcome;
      },
    };
    return { deps, calls };
  };

  test("clean: additions and non-breaking changes pass; snapshot then detect with the strict flags", () => {
    const { deps, calls } = fakeDeps({ bc: () => ({ status: 0 }) });
    expect(classifyExportedTs("mb", "head", deps)).toBe("clean");
    expect(calls.bc.map((c) => c.args[0])).toEqual(["snapshot", "detect"]);
    const [snap, detect] = calls.bc;
    expect(snap?.args).toContain("--fail-on-skipped");
    for (const flag of ["--fail-on-breaking", "--fail-on-skipped", "--no-ai"]) {
      expect(detect?.args).toContain(flag);
    }
    expect(detect?.args).toContain("--baseline");
    expect(snap?.args.indexOf("--output")).toBeGreaterThan(-1);
  });

  describe("base dependencies when the lockfile changed", () => {
    /** Base source only type-checks (emit status 0) against its own install, like hono/bun removed in a newer hono. */
    const withBaseInstall = (o: {
      changed: boolean;
      install?: (srcRoot: string) => ChildOutcome;
      baseTsError?: boolean;
    }) => {
      const { deps, calls } = fakeDeps({ bc: () => ({ status: 0 }) });
      const seen = {
        installs: [] as string[],
        links: [] as string[],
        baseInstalled: false,
      };
      const diag = new Diagnostics();
      deps.diag = diag;
      deps.lockfileChanged = () => o.changed;
      deps.installBaseDeps = (srcRoot) => {
        seen.installs.push(srcRoot);
        const r = o.install?.(srcRoot) ?? { status: 0 };
        if (r.status === 0 && !r.error) seen.baseInstalled = true;
        return r;
      };
      deps.linkIntoCheckout = (_dest, side, opts) => {
        seen.links.push(`${side}:${opts?.ownDependencies ? "own" : "shared"}`);
      };
      const emit = deps.emit;
      deps.emit = (tsconfigPath) => {
        const isBase = tsconfigPath.includes("base-");
        if (isBase && (o.baseTsError || !(seen.baseInstalled || !o.changed))) {
          // TS2307 against the shared (head) node_modules, or a genuine error
          return { status: 2, output: "error TS2307: hono/bun" };
        }
        return emit(tsconfigPath);
      };
      return { deps, calls, seen, diag };
    };

    test("changed lockfile: base installs its own deps, links no shared ones, and classifies", () => {
      const { deps, seen, diag } = withBaseInstall({ changed: true });
      expect(classifyExportedTs("mb", "head", deps)).toBe("clean");
      expect(seen.installs).toHaveLength(1);
      expect(seen.installs[0]).toContain("base-src");
      expect(seen.links).toEqual(["base:own", "head:shared"]);
      expect(diag.timingLines().join("\n")).toContain("phase install base: ");
    });

    test("unchanged lockfile: shared node_modules, no install runs", () => {
      const { deps, seen } = withBaseInstall({ changed: false });
      expect(classifyExportedTs("mb", "head", deps)).toBe("clean");
      expect(seen.installs).toEqual([]);
      expect(seen.links).toEqual(["base:shared", "head:shared"]);
    });

    test("the TS2307 base failure is what the shared link yields (red case)", () => {
      const { deps, diag } = withBaseInstall({ changed: false });
      // simulate a dependency upgrade the lockfile check missed: shared link cannot resolve base imports
      deps.lockfileChanged = () => false;
      const emit = deps.emit;
      deps.emit = (t) =>
        t.includes("base-") ? { status: 2, output: "TS2307" } : emit(t);
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      expect(diag.failureLines().join("\n")).toContain(
        "failing phase: emit base",
      );
    });

    test("install failure fails closed naming the install base phase", () => {
      const { deps, diag } = withBaseInstall({
        changed: true,
        install: () => ({ status: 1, output: "lockfile had changes" }),
      });
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      expect(diag.failureLines().join("\n")).toContain(
        "failing phase: install base",
      );
    });

    test("install timeout fails closed naming the install base phase", () => {
      const { deps, diag } = withBaseInstall({
        changed: true,
        install: () => ({ status: null, error: true, timedOut: true }),
      });
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      const out = diag.failureLines().join("\n");
      expect(out).toContain("failing phase: install base");
      expect(out).toContain("timed out: yes");
    });

    test("a missing base lockfile fails closed naming the install base phase", () => {
      const { deps, diag } = withBaseInstall({
        changed: true,
        install: () => ({
          status: null,
          error: true,
          errorMessage: "base revision has no bun.lock",
        }),
      });
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      const out = diag.failureLines().join("\n");
      expect(out).toContain("failing phase: install base");
      expect(out).toContain("no bun.lock");
    });

    test("a genuine tsc error in base source still fails closed after a good install", () => {
      const { deps, seen, diag } = withBaseInstall({
        changed: true,
        baseTsError: true,
      });
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      expect(seen.installs).toHaveLength(1);
      expect(diag.failureLines().join("\n")).toContain(
        "failing phase: emit base",
      );
    });

    test("a lockfile check that throws fails closed", () => {
      const { deps, seen, diag } = withBaseInstall({ changed: true });
      deps.lockfileChanged = () => {
        throw new Error("git show bun.lock failed");
      };
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      expect(seen.installs).toEqual([]);
      expect(diag.failureLines().join("\n")).toContain("lockfile check");
    });
  });

  test("each side's emit resolves the generated subpath to its own checkout, outside the compared surface", () => {
    const { deps, calls } = fakeDeps({
      extraLibExport: "./admin-types",
      bc: () => ({ status: 0 }),
    });
    const seen: Record<string, ReturnType<typeof JSON.parse>> = {};
    const emit = deps.emit;
    deps.emit = (tsconfigPath) => {
      const cfg = JSON.parse(readFileSync(tsconfigPath, "utf8"));
      seen[tsconfigPath.includes("base-") ? "base" : "head"] = cfg;
      return emit(tsconfigPath);
    };
    expect(classifyExportedTs("mb", "head", deps)).toBe("clean");
    expect(calls.emits).toBe(2);
    for (const side of ["base", "head"]) {
      const cfg = seen[side];
      const root = cfg.compilerOptions.rootDir as string;
      expect(root).toContain(`${side}-src`);
      expect(
        cfg.compilerOptions.paths["@app-vitals/agent-lib/admin-types"],
      ).toEqual([join(root, "lib", "extra.ts")]);
      // not compared: absent from the emitted entry files
      expect(cfg.files).not.toContain(join(root, "lib", "extra.ts"));
    }
  });

  test("breaking: exit 1 with hasBreakingChanges in the report", () => {
    const { deps } = fakeDeps({
      bc: (args) =>
        args[0] === "detect"
          ? { status: 1, report: { hasBreakingChanges: true } }
          : { status: 0 },
    });
    expect(classifyExportedTs("mb", "head", deps)).toBe("breaking");
  });

  test("reportDir receives report.json after detect, even though scratch is removed", () => {
    const out = scratchRoot();
    const { deps } = fakeDeps({
      bc: (args) =>
        args[0] === "detect"
          ? { status: 1, report: { hasBreakingChanges: true, packages: [] } }
          : { status: 0 },
    });
    deps.reportDir = out;
    expect(classifyExportedTs("mb", "head", deps)).toBe("breaking");
    expect(JSON.parse(readFileSync(join(out, "report.json"), "utf8"))).toEqual({
      hasBreakingChanges: true,
      packages: [],
    });
  });

  test("reportDir is left empty when detect wrote no report", () => {
    const out = scratchRoot();
    const { deps } = fakeDeps({ bc: () => ({ status: 0 }) });
    deps.reportDir = out;
    expect(classifyExportedTs("mb", "head", deps)).toBe("clean");
    expect(existsSync(join(out, "report.json"))).toBe(false);
  });

  test("skipped subpath: exit 1 without a breaking report fails closed", () => {
    const { deps } = fakeDeps({
      bc: (args) =>
        args[0] === "detect"
          ? {
              status: 1,
              report: { hasBreakingChanges: false, skippedEntries: [{}] },
            }
          : { status: 0 },
    });
    expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
  });

  test("skipped subpath while snapshotting the baseline fails closed", () => {
    const { deps, calls } = fakeDeps({
      bc: (args) => (args[0] === "snapshot" ? { status: 1 } : { status: 0 }),
    });
    expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
    expect(calls.bc).toHaveLength(1);
  });

  test("declaration emit failure (non-zero or spawn error) fails closed without running break-check", () => {
    const a = fakeDeps({ emitStatus: () => 2 });
    expect(classifyExportedTs("mb", "head", a.deps)).toBe("failed");
    expect(a.calls.bc).toHaveLength(0);
    const b = fakeDeps({ emitError: true });
    expect(classifyExportedTs("mb", "head", b.deps)).toBe("failed");
    const c = fakeDeps({ emitStatus: (n) => (n === 2 ? 1 : 0) }); // head side fails
    expect(classifyExportedTs("mb", "head", c.deps)).toBe("failed");
  });

  test("checkout failure fails closed", () => {
    const { deps } = fakeDeps({
      checkout: () => {
        throw new Error("git archive");
      },
    });
    expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
  });

  test("break-check non-zero (other than a breaking verdict), signal or spawn error fails closed", () => {
    for (const bad of [
      { status: 2 },
      { status: null },
      { status: 0, error: true },
    ]) {
      const { deps } = fakeDeps({ bc: () => bad });
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
    }
    const detectOnly = fakeDeps({
      bc: (args) => (args[0] === "detect" ? { status: 3 } : { status: 0 }),
    });
    expect(classifyExportedTs("mb", "head", detectOnly.deps)).toBe("failed");
    const detectSpawn = fakeDeps({
      bc: (args) =>
        args[0] === "detect" ? { status: null, error: true } : { status: 0 },
    });
    expect(classifyExportedTs("mb", "head", detectSpawn.deps)).toBe("failed");
  });

  test("a missing declaration for an exported subpath fails closed", () => {
    const { deps } = fakeDeps({});
    const emit = deps.emit;
    deps.emit = (p) => {
      emit(p);
      rmSync(join(dirname(p), "head-decl", "lib", "x.d.ts"), { force: true });
      return { status: 0 };
    };
    expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
  });

  test("the child env never carries an Anthropic or break-check key, or the gate's secrets", () => {
    const { deps, calls } = fakeDeps({
      env: {
        PATH: "/bin",
        HOME: "/home/x",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        BREAK_CHECK_ANTHROPIC_API_KEY: "sk-ant-secret",
        BREAK_CHECK_AI_MODEL: "m",
        SHIPWRIGHT_TASK_STORE_TOKEN: "tok",
      },
    });
    classifyExportedTs("mb", "head", deps);
    expect(calls.bc.length).toBe(2);
    for (const c of calls.bc) {
      expect(Object.keys(c.env).sort()).toEqual(["HOME", "PATH"]);
      expect(JSON.stringify(c)).not.toContain("sk-ant-secret");
    }
  });

  test("config disables version-bump checks and the AI reviewer; manifests point at emitted .d.ts", () => {
    const { deps, calls } = fakeDeps({});
    deps.keepScratch = true;
    classifyExportedTs("mb", "head", deps);
    const cfgPath = calls.bc[0]?.args[
      calls.bc[0].args.indexOf("--config") + 1
    ] as string;
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    expect(cfg.checkVersionBump).toBe(false);
    expect(cfg.ai).toEqual({ enabled: false });
    expect(cfg.packages).toEqual(["lib", "runtime", "admin"]);
    const manifest = JSON.parse(
      readFileSync(join(dirname(cfgPath), "admin", "package.json"), "utf8"),
    );
    expect(manifest.exports).toEqual({ "./x": { types: "./src/x.d.ts" } });
    expect(manifest.name).toBe("@app-vitals/agent-admin");
  });

  test("identical declarations on both sides need no break-check run", () => {
    const { deps, calls } = fakeDeps({
      declOf: () => "export declare const v: 1;",
    });
    expect(classifyExportedTs("mb", "head", deps)).toBe("clean");
    expect(calls.emits).toBe(2);
    expect(calls.bc).toHaveLength(0);
  });

  test("only affected subpaths reach break-check; checkAll snapshots everything", () => {
    const declOf = (side: "base" | "head", file: string) =>
      file === "lib/x.d.ts" && side === "head"
        ? "export declare const v: 2;"
        : "export declare const v: 1;";
    const one = fakeDeps({ declOf });
    one.deps.keepScratch = true;
    classifyExportedTs("mb", "head", one.deps);
    const cfgPath = one.calls.bc[0]?.args[
      one.calls.bc[0].args.indexOf("--config") + 1
    ] as string;
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).packages).toEqual(["lib"]);

    const all = fakeDeps({ declOf });
    all.deps.checkAll = true;
    all.deps.keepScratch = true;
    classifyExportedTs("mb", "head", all.deps);
    const allCfg = all.calls.bc[0]?.args[
      all.calls.bc[0].args.indexOf("--config") + 1
    ] as string;
    expect(JSON.parse(readFileSync(allCfg, "utf8")).packages).toEqual([
      "lib",
      "runtime",
      "admin",
    ]);
  });

  /** Rewrites one side's lib manifest exports after the fake checkout. */
  const editLibExports = (
    deps: ExportsDeps,
    rev: "mb" | "head",
    edit: (exp: Record<string, unknown>) => void,
  ) => {
    const checkout = deps.checkout;
    deps.checkout = (r, dest) => {
      checkout(r, dest);
      if (r !== rev) return;
      const p = join(dest, "lib", "package.json");
      const m = JSON.parse(readFileSync(p, "utf8"));
      edit(m.exports);
      writeFileSync(p, JSON.stringify(m));
    };
  };

  test("a TS subpath removed at head is breaking without running break-check", () => {
    const { deps, calls } = fakeDeps({ extraLibExport: "./extra" });
    editLibExports(deps, "head", (e) => {
      delete e["./extra"];
    });
    expect(classifyExportedTs("mb", "head", deps)).toBe("breaking");
    expect(calls.bc).toHaveLength(0);
  });

  test("a TS subpath retargeted to a non-TS file is breaking", () => {
    const { deps } = fakeDeps({ extraLibExport: "./extra" });
    editLibExports(deps, "head", (e) => {
      e["./extra"] = "./extra.json";
    });
    expect(classifyExportedTs("mb", "head", deps)).toBe("breaking");
  });

  test("an excluded non-TS export removed or retargeted at head is breaking", () => {
    for (const [key, target] of [
      ["./theme-tokens.json", "./src/theme-tokens.json"],
      ["./web/*", "./web/*"],
    ] as const) {
      const removed = fakeDeps({ declOf: () => "export declare const v: 1;" });
      editLibExports(removed.deps, "mb", (e) => {
        e[key] = target;
      });
      expect(classifyExportedTs("mb", "head", removed.deps)).toBe("breaking");
      expect(removed.calls.bc).toHaveLength(0);

      const retargeted = fakeDeps({
        declOf: () => "export declare const v: 1;",
      });
      editLibExports(retargeted.deps, "mb", (e) => {
        e[key] = target;
      });
      editLibExports(retargeted.deps, "head", (e) => {
        e[key] = `${target}.moved`;
      });
      expect(classifyExportedTs("mb", "head", retargeted.deps)).toBe(
        "breaking",
      );
    }
  });

  describe("generated ./admin-types subpath", () => {
    const withAdminTypes = (deps: ExportsDeps, revs: ("mb" | "head")[]) => {
      for (const rev of revs) {
        editLibExports(deps, rev, (e) => {
          e["./admin-types"] = "./admin-types.ts";
        });
      }
    };
    // Additive regeneration: head adds components.schemas members.
    const regenDecl = (side: "base" | "head", file: string) =>
      file === "lib/admin-types.d.ts"
        ? `export interface components { schemas: { A: string${side === "head" ? "; B: string" : ""} } }`
        : "export declare const v: 1;";

    test("is excluded from the snapshot with its own reason", () => {
      const plan = planSubpaths(
        { "./x": "./x.ts", "./admin-types": "./admin-types.ts" },
        () => [],
        GENERATED_SUBPATHS.lib,
      );
      expect(plan.entries).toEqual({ "./x": "./x.ts" });
      expect(plan.excluded).toEqual({
        "./admin-types": GENERATED_EXCLUSION_REASON,
      });
      expect(GENERATED_EXCLUSION_REASON).not.toBe(NON_TS_EXCLUSION_REASON);
    });

    test("an additive regeneration of the generated types is clean", () => {
      const { deps, calls } = fakeDeps({
        declOf: (side, file) => regenDecl(side, file),
        bc: () => ({ status: 1, report: { hasBreakingChanges: true } }),
      });
      withAdminTypes(deps, ["mb", "head"]);
      expect(classifyExportedTs("mb", "head", deps)).toBe("clean");
      expect(calls.bc).toHaveLength(0);
    });

    test("removing or retargeting the ./admin-types export is breaking", () => {
      const removed = fakeDeps({ declOf: regenDecl });
      withAdminTypes(removed.deps, ["mb"]);
      expect(classifyExportedTs("mb", "head", removed.deps)).toBe("breaking");

      const retargeted = fakeDeps({ declOf: regenDecl });
      withAdminTypes(retargeted.deps, ["mb"]);
      editLibExports(retargeted.deps, "head", (e) => {
        e["./admin-types"] = "./admin-types.moved.ts";
      });
      expect(classifyExportedTs("mb", "head", retargeted.deps)).toBe(
        "breaking",
      );
    });
  });

  test("an unchanged excluded non-TS export is clean", () => {
    const { deps, calls } = fakeDeps({
      declOf: () => "export declare const v: 1;",
    });
    for (const rev of ["mb", "head"] as const) {
      editLibExports(deps, rev, (e) => {
        e["./theme-tokens.json"] = "./src/theme-tokens.json";
      });
    }
    expect(classifyExportedTs("mb", "head", deps)).toBe("clean");
    expect(calls.bc).toHaveLength(0);
  });

  test("a PR that only adds a subpath is clean without running break-check (no empty base manifest)", () => {
    const { deps, calls } = fakeDeps({
      extraLibExport: "./extra",
      declOf: () => "export declare const v: 1;",
    });
    editLibExports(deps, "mb", (e) => {
      delete e["./extra"];
    });
    expect(classifyExportedTs("mb", "head", deps)).toBe("clean");
    expect(calls.bc).toHaveLength(0);
  });

  test("a subpath added at head is never compared; changed shared subpaths still are", () => {
    const { deps, calls } = fakeDeps({ extraLibExport: "./extra" });
    // base has no extra export: give base a different manifest
    const checkout = deps.checkout;
    deps.checkout = (rev, dest) => {
      checkout(rev, dest);
      if (rev === "mb") {
        const p = join(dest, "lib", "package.json");
        const m = JSON.parse(readFileSync(p, "utf8"));
        delete m.exports["./extra"];
        writeFileSync(p, JSON.stringify(m));
      }
    };
    deps.keepScratch = true;
    expect(classifyExportedTs("mb", "head", deps)).toBe("clean");
    expect(calls.bc.map((c) => c.args[0])).toEqual(["snapshot", "detect"]);
    for (const c of calls.bc) {
      const cfg = c.args[c.args.indexOf("--config") + 1] as string;
      const m = JSON.parse(
        readFileSync(join(dirname(cfg), "lib", "package.json"), "utf8"),
      );
      expect(Object.keys(m.exports)).toEqual(["./x"]);
    }
  });

  test("declarations referencing Bun or NodeJS globals get the bun-types reference", () => {
    const { deps, calls } = fakeDeps({
      declOf: (side) =>
        `export declare const p: typeof Bun.spawn; export declare const n: ${side === "base" ? 1 : 2};`,
    });
    deps.keepScratch = true;
    classifyExportedTs("mb", "head", deps);
    const cfgPath = calls.bc[0]?.args[
      calls.bc[0].args.indexOf("--config") + 1
    ] as string;
    const text = readFileSync(join(dirname(cfgPath), "lib", "x.d.ts"), "utf8");
    expect(text.startsWith('/// <reference types="bun-types" />')).toBe(true);
  });
  describe("diagnostics", () => {
    const withDiag = (o: Parameters<typeof fakeDeps>[0]) => {
      let t = 0;
      const diag = new Diagnostics({ now: () => (t += 1000) });
      const f = fakeDeps(o);
      f.deps.diag = diag;
      return { ...f, diag };
    };

    test("a failed detect records the phase, exit status and output tail", () => {
      const { deps, diag } = withDiag({
        bc: (args) =>
          args[0] === "detect"
            ? { status: 3, output: "boom line 1\nboom line 2" }
            : { status: 0 },
      });
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      const out = diag.failureLines().join("\n");
      expect(out).toContain("failing phase: detect");
      expect(out).toContain("exit status: 3");
      expect(out).toContain("timed out: no");
      expect(out).toContain("boom line 2");
    });

    test("a failed snapshot names the snapshot phase", () => {
      const { deps, diag } = withDiag({
        bc: (args) =>
          args[0] === "snapshot"
            ? { status: null, signal: "SIGSEGV" }
            : { status: 0 },
      });
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      const out = diag.failureLines().join("\n");
      expect(out).toContain("failing phase: snapshot");
      expect(out).toContain("signal: SIGSEGV");
    });

    test("a timed-out child names the timeout", () => {
      const { deps, diag } = withDiag({
        bc: (args) =>
          args[0] === "detect"
            ? { status: null, signal: "SIGKILL", timedOut: true, error: true }
            : { status: 0 },
      });
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      const out = diag.failureLines().join("\n");
      expect(out).toContain("timed out: yes");
      expect(out).toContain("BREAKING_CHANGE_CHILD_TIMEOUT_MS");
    });

    test("a head emit failure is attributed to emit head", () => {
      const { deps, diag } = withDiag({
        emitStatus: (n) => (n === 2 ? 2 : 0),
      });
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      expect(diag.failureLines().join("\n")).toContain(
        "failing phase: emit head",
      );
    });

    test("a skipped subpath (exit 1, no breaking report) is explained", () => {
      const { deps, diag } = withDiag({
        bc: (args) =>
          args[0] === "detect"
            ? { status: 1, report: { hasBreakingChanges: false } }
            : { status: 0 },
      });
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      const out = diag.failureLines().join("\n");
      expect(out).toContain("failing phase: detect");
      expect(out).toContain("without a breaking report");
    });

    test("a thrown error prints its message against the running phase", () => {
      const { deps, diag } = withDiag({
        checkout: () => {
          throw new Error("archive exploded");
        },
      });
      expect(classifyExportedTs("mb", "head", deps)).toBe("failed");
      const out = diag.failureLines().join("\n");
      expect(out).toContain("failing phase: checkout");
      expect(out).toContain("archive exploded");
    });

    test("phase timings cover checkout, both emits, snapshot and detect on success", () => {
      const { deps, diag } = withDiag({ bc: () => ({ status: 0 }) });
      expect(classifyExportedTs("mb", "head", deps)).toBe("clean");
      const out = diag.timingLines().join("\n");
      for (const p of [
        "phase checkout: ",
        "phase emit base: ",
        "phase emit head: ",
        "phase snapshot: ",
        "phase detect: ",
        "total: ",
      ]) {
        expect(out).toContain(p);
      }
      expect(diag.failureLines()).toEqual([]);
    });

    test("secret env values and URLs never reach the printed lines", () => {
      let t = 0;
      const diag = new Diagnostics({
        now: () => (t += 1),
        env: { MY_API_TOKEN: "s3cr3t-value", PATH: "/bin" },
      });
      diag.fail(
        "detect",
        {
          status: 2,
          output: "auth s3cr3t-value at https://host.example/x?k=1",
        },
        "failed with s3cr3t-value",
      );
      const out = diag.failureLines().join("\n");
      expect(out).not.toContain("s3cr3t-value");
      expect(out).not.toContain("host.example");
      expect(out).toContain("<redacted>");
    });

    test("captured output is bounded", () => {
      const big = `${"x".repeat(100)}\n`.repeat(2000);
      expect(boundedTail(big).length).toBe(MAX_CAPTURE_BYTES);
      let t = 0;
      const diag = new Diagnostics({ now: () => (t += 1) });
      diag.fail("detect", { status: 2, output: big });
      expect(diag.failureLines().length).toBeLessThan(40);
    });
  });

  describe("child timeout", () => {
    test("defaults generously and is configurable by env", () => {
      expect(childTimeoutMs({})).toBeGreaterThanOrEqual(10 * 60 * 1000);
      expect(childTimeoutMs({ BREAKING_CHANGE_CHILD_TIMEOUT_MS: "1500" })).toBe(
        1500,
      );
      expect(childTimeoutMs({ BREAKING_CHANGE_CHILD_TIMEOUT_MS: "x" })).toBe(
        childTimeoutMs({}),
      );
    });

    test("a real child past the timeout is killed and reported as timed out", async () => {
      const { spawnSync } = await import("node:child_process");
      const r = spawnSync("sleep", ["5"], {
        encoding: "utf8",
        timeout: 100,
        killSignal: "SIGKILL",
      });
      const o = describeSpawn(r);
      expect(o.timedOut).toBe(true);
      expect(o.status).toBeNull();
      expect(o.signal).toBe("SIGKILL");
    });

    test("describeSpawn captures a failing child's output tail", async () => {
      const { spawnSync } = await import("node:child_process");
      const r = spawnSync("sh", ["-c", "echo out; echo err >&2; exit 4"], {
        encoding: "utf8",
      });
      const o = describeSpawn(r);
      expect(o.status).toBe(4);
      expect(o.timedOut).toBeUndefined();
      expect(o.output).toContain("out");
      expect(o.output).toContain("err");
    });
  });
});

describe("Zod schema constants", () => {
  test("the break-check config acknowledges *Schema changes once per package", () => {
    expect(SCHEMA_ACKNOWLEDGED_CHANGES).toEqual([
      "@app-vitals/agent-lib#*Schema",
      "@app-vitals/agent-runtime#*Schema",
      "@app-vitals/agent-admin#*Schema",
    ]);
    const cfg = JSON.parse(breakCheckConfig(["lib"]));
    expect(cfg.acknowledgedChanges).toEqual(SCHEMA_ACKNOWLEDGED_CHANGES);
  });

  test("schemaExportNames lists exported *Schema constants only, keyed by file", () => {
    const decls = new Map([
      [
        "admin/src/a.d.ts",
        "export declare const FooSchema: z.ZodObject<{}>;\nexport declare const bar: 1;\ndeclare const HiddenSchema: 1;\nexport declare function makeSchema(): void;",
      ],
      ["lib/b.d.ts", "export declare const BazSchema: 2;"],
    ]);
    expect([...schemaExportNames(decls)].sort()).toEqual([
      "admin/src/a.d.ts#FooSchema",
      "lib/b.d.ts#BazSchema",
    ]);
  });

  test("removedSchemaExports: removal, rename and move are reported; additions are not", () => {
    const base = new Set(["a.d.ts#FooSchema", "a.d.ts#BarSchema"]);
    expect(removedSchemaExports(base, base)).toEqual([]);
    expect(
      removedSchemaExports(base, new Set([...base, "a.d.ts#NewSchema"])),
    ).toEqual([]);
    expect(removedSchemaExports(base, new Set(["a.d.ts#BarSchema"]))).toEqual([
      "a.d.ts#FooSchema",
    ]);
    expect(
      removedSchemaExports(
        base,
        new Set(["a.d.ts#FooRenamedSchema", "a.d.ts#BarSchema"]),
      ),
    ).toEqual(["a.d.ts#FooSchema"]);
    expect(
      removedSchemaExports(
        base,
        new Set(["b.d.ts#FooSchema", "a.d.ts#BarSchema"]),
      ),
    ).toEqual(["a.d.ts#FooSchema"]);
  });

  /**
   * Fake break-check that reports a change as breaking unless the head config
   * acknowledges its name, the way the real tool applies acknowledgedChanges.
   */
  const run = (o: {
    base: string;
    head: string;
    change: string;
    listSchemaNames?: ExportsDeps["listSchemaNames"];
  }) => {
    let detects = 0;
    const deps: ExportsDeps = {
      tmpRoot: scratchRoot(),
      env: { PATH: "/bin" },
      listSchemaNames: o.listSchemaNames,
      checkout: (_rev, dest) => {
        for (const dir of ["lib", "runtime", "admin"]) {
          const src = dir === "admin" ? "src/" : "";
          mkdirSync(join(dest, dir, ...(src ? ["src"] : [])), {
            recursive: true,
          });
          writeFileSync(
            join(dest, dir, "package.json"),
            JSON.stringify({
              name: `@app-vitals/agent-${dir}`,
              version: "1.0.0",
              exports: { "./x": `./${src}x.ts` },
            }),
          );
        }
      },
      emit: (tsconfigPath) => {
        const cfg = JSON.parse(readFileSync(tsconfigPath, "utf8"));
        const side = tsconfigPath.includes("base-") ? "base" : "head";
        for (const f of cfg.files as string[]) {
          const out = join(
            cfg.compilerOptions.outDir,
            relative(cfg.compilerOptions.rootDir, f).replace(/\.ts$/, ".d.ts"),
          );
          mkdirSync(dirname(out), { recursive: true });
          writeFileSync(out, side === "base" ? o.base : o.head);
        }
        return { status: 0 };
      },
      breakCheck: (args) => {
        if (args[0] !== "detect") return { status: 0 };
        detects++;
        const cfg = JSON.parse(
          readFileSync(args[args.indexOf("--config") + 1] as string, "utf8"),
        ) as { acknowledgedChanges: string[] };
        const acked = cfg.acknowledgedChanges.some(
          (a) => a.endsWith("#*Schema") && o.change.endsWith("Schema"),
        );
        if (acked) return { status: 0 };
        writeFileSync(
          args[args.indexOf("--output") + 1] as string,
          JSON.stringify({ hasBreakingChanges: true }),
        );
        return { status: 1 };
      },
    };
    return {
      result: classifyExportedTs("mb", "head", deps),
      detects: () => detects,
    };
  };

  const schema = (fields: string, name = "FooSchema") =>
    `export declare const ${name}: z.ZodObject<{ ${fields} }>;`;

  test("adding an optional or a required field to a schema is clean", () => {
    for (const added of ["b?: string", "b: string"]) {
      const r = run({
        base: schema("a: string"),
        head: schema(`a: string; ${added}`),
        change: "FooSchema",
      });
      expect(r.result).toBe("clean");
      expect(r.detects()).toBe(1);
    }
  });

  test("removing a field or changing its kind on an existing schema is accepted (documented gap)", () => {
    expect(
      run({
        base: schema("a: string; b: string"),
        head: schema("a: string"),
        change: "FooSchema",
      }).result,
    ).toBe("clean");
    expect(
      run({
        base: schema("a: string"),
        head: schema("a: number"),
        change: "FooSchema",
      }).result,
    ).toBe("clean");
  });

  test("removing a schema export is breaking via the name guard", () => {
    const r = run({
      base: schema("a: string"),
      head: "export declare const other: 1;",
      change: "FooSchema",
    });
    expect(r.result).toBe("breaking");
    expect(r.detects()).toBe(0);
  });

  test("renaming a schema export is breaking via the name guard", () => {
    expect(
      run({
        base: schema("a: string"),
        head: schema("a: string", "FooRenamedSchema"),
        change: "FooSchema",
      }).result,
    ).toBe("breaking");
  });

  test("controls: a removed non-schema export and a changed function signature stay breaking", () => {
    expect(
      run({
        base: "export declare const keep: 1;\nexport declare const gone: 1;",
        head: "export declare const keep: 1;",
        change: "gone",
      }).result,
    ).toBe("breaking");
    expect(
      run({
        base: "export declare function f(a: string): void;",
        head: "export declare function f(a: string, b: number): void;",
        change: "f",
      }).result,
    ).toBe("breaking");
  });

  test("the name listing is injectable", () => {
    const names = (d: Map<string, string>) =>
      new Set(
        [...d.values()].some((c) => c.includes("OLD"))
          ? ["x.d.ts#OldSchema"]
          : [],
      );
    expect(
      run({
        base: "// OLD",
        head: "// NEW",
        change: "x",
        listSchemaNames: names,
      }).result,
    ).toBe("breaking");
    expect(
      run({
        base: "// NEW",
        head: "// OLD",
        change: "xSchema",
        listSchemaNames: names,
      }).result,
    ).toBe("clean");
  });
});

describe("makeLinkIntoCheckout", () => {
  const setup = () => {
    const repoRoot = scratchRoot();
    for (const rel of [
      "node_modules",
      "admin/prisma/client",
      "chat/prisma/client",
    ]) {
      mkdirSync(join(repoRoot, rel), { recursive: true });
    }
    const dest = scratchRoot();
    for (const rel of ["admin/prisma/schema", "chat/prisma"]) {
      mkdirSync(join(dest, rel), { recursive: true });
    }
    writeFileSync(join(dest, "chat/prisma/schema.prisma"), "");
    return { repoRoot, dest };
  };

  test("head symlinks the working tree's Prisma clients and never generates", () => {
    const { repoRoot, dest } = setup();
    const generated: string[] = [];
    makeLinkIntoCheckout(repoRoot, (...a) => generated.push(a.join("|")))(
      dest,
      "head",
    );
    expect(generated).toEqual([]);
    for (const rel of ["admin/prisma/client", "chat/prisma/client"]) {
      expect(lstatSync(join(dest, rel)).isSymbolicLink()).toBe(true);
    }
    expect(lstatSync(join(dest, "node_modules")).isSymbolicLink()).toBe(true);
  });

  test("base generates each client from its own schema and links no client", () => {
    const { repoRoot, dest } = setup();
    const generated: string[][] = [];
    makeLinkIntoCheckout(repoRoot, (...a) => generated.push(a))(dest, "base");
    expect(generated).toEqual([
      [dest, "admin", "prisma/schema"],
      [dest, "chat", "prisma/schema.prisma"],
    ]);
    for (const rel of ["admin/prisma/client", "chat/prisma/client"]) {
      expect(existsSync(join(dest, rel))).toBe(false);
    }
    expect(lstatSync(join(dest, "node_modules")).isSymbolicLink()).toBe(true);
  });

  test("a generate failure propagates (fail closed, no fallback to the head client)", () => {
    const { repoRoot, dest } = setup();
    const link = makeLinkIntoCheckout(repoRoot, () => {
      throw new Error("prisma generate");
    });
    expect(() => link(dest, "base")).toThrow("prisma generate");
    expect(existsSync(join(dest, "admin/prisma/client"))).toBe(false);
  });
});

test("makeLinkIntoCheckout links no shared node_modules for a base with its own", () => {
  const repoRoot = scratchRoot();
  mkdirSync(join(repoRoot, "node_modules"), { recursive: true });
  mkdirSync(join(repoRoot, "lib/node_modules"), { recursive: true });
  const dest = scratchRoot();
  makeLinkIntoCheckout(repoRoot, () => {})(dest, "base", {
    ownDependencies: true,
  });
  expect(existsSync(join(dest, "node_modules"))).toBe(false);
  expect(existsSync(join(dest, "lib/node_modules"))).toBe(false);
});

test("makeLinkIntoCheckout skips generation when the base has no schema", () => {
  const generated: string[] = [];
  makeLinkIntoCheckout(scratchRoot(), (...a) => generated.push(a.join("|")))(
    scratchRoot(),
    "base",
  );
  expect(generated).toEqual([]);
});

test("makeLinkIntoCheckout times prisma generate under its own phase", () => {
  const repoRoot = scratchRoot();
  const dest = scratchRoot();
  mkdirSync(join(dest, "admin/prisma"), { recursive: true });
  writeFileSync(join(dest, "admin/prisma/schema"), "");
  let t = 0;
  const diag = new Diagnostics({ now: () => (t += 1000) });
  makeLinkIntoCheckout(repoRoot, () => {}, diag)(dest, "base");
  expect(diag.timingLines().join("\n")).toContain(
    "phase prisma generate: 1.0s",
  );
});

describe("workspacePaths", () => {
  const plan = { entries: { "./x": "./x.ts" }, excluded: {} };
  test("maps generated subpaths to this side's own file; they stay out of the plan entries", () => {
    const paths = workspacePaths("/s", [
      {
        name: "p-lib",
        dir: "lib",
        plan,
        exportsMap: { "./x": "./x.ts", "./admin-types": "./admin-types.ts" },
        generated: ["./admin-types"],
      },
    ]);
    expect(paths).toEqual({
      "p-lib/x": ["/s/lib/x.ts"],
      "p-lib/admin-types": ["/s/lib/admin-types.ts"],
    });
    expect(Object.keys(plan.entries)).toEqual(["./x"]);
  });

  test("a generated subpath with a non-TS or missing target is not mapped", () => {
    const paths = workspacePaths("/s", [
      {
        name: "p-lib",
        dir: "lib",
        plan,
        exportsMap: { "./a": "./a.json" },
        generated: ["./a", "./gone"],
      },
    ]);
    expect(Object.keys(paths)).toEqual(["p-lib/x"]);
  });
});
