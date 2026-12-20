/**
 * lib/plugin-gen/engine.unit.test.ts
 *
 * Unit tests for the template engine and target registry. Targets here are
 * throwaway definitions so the engine is exercised without any shipped target.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getTarget,
  PluginGenError,
  type PluginTarget,
  registerTarget,
  renderTemplate,
} from "./engine.ts";

const alpha: PluginTarget = {
  name: "engine-alpha",
  tokens: {
    pluginRoot: "$ALPHA_ROOT",
    configDir: ".alpha/conf",
    command: (plugin, name) => `/${plugin}:${name}`,
  },
  mapPath: (p) => p,
  fragmentDir: "fragments/engine-alpha",
};

let root: string;

beforeAll(() => {
  registerTarget(alpha);
  root = mkdtempSync(join(tmpdir(), "plugin-gen-engine-"));
  const dir = join(root, "fragments", "engine-alpha");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "greeting.md"), "Hello from {% plugin_root %}.");
  writeFileSync(join(dir, "nested.md"), "outer {% include greeting %}");
  writeFileSync(join(dir, "loop-a.md"), "{% include loop-b %}");
  writeFileSync(join(dir, "loop-b.md"), "{% include loop-a %}");
  writeFileSync(join(dir, "bad.md"), "line one\n{% nope %}\n");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function render(template: string, file = "src/doc.md"): string {
  return renderTemplate(template, {
    target: "engine-alpha",
    file,
    fragmentsRoot: root,
  });
}

function renderError(template: string, file = "src/doc.md"): PluginGenError {
  try {
    render(template, file);
  } catch (err) {
    expect(err).toBeInstanceOf(PluginGenError);
    return err as PluginGenError;
  }
  throw new Error("expected renderTemplate to throw");
}

describe("renderTemplate tags", () => {
  test("plugin_root renders the target's plugin root", () => {
    expect(render("run {% plugin_root %}/bin/x")).toBe("run $ALPHA_ROOT/bin/x");
  });

  test("config_dir renders the target's config dir", () => {
    expect(render("see {%config_dir%}/state")).toBe("see .alpha/conf/state");
  });

  test("cmd renders the target's command form", () => {
    expect(render("use {% cmd shipwright:dev-task %} now")).toBe(
      "use /shipwright:dev-task now",
    );
  });

  test("text without tags passes through unchanged", () => {
    const text = "plain {text} with % and { braces }\n";
    expect(render(text)).toBe(text);
  });

  test("multiple tags on several lines all render", () => {
    expect(render("{% plugin_root %}\n{% config_dir %}\n{% cmd a:b %}")).toBe(
      "$ALPHA_ROOT\n.alpha/conf\n/a:b",
    );
  });

  test("accepts a target object as well as a registered name", () => {
    const out = renderTemplate("{% config_dir %}", {
      target: alpha,
      file: "x.md",
      fragmentsRoot: root,
    });
    expect(out).toBe(".alpha/conf");
  });
});

describe("renderTemplate errors", () => {
  test("unknown tag reports file and line", () => {
    const err = renderError("one\ntwo\nthree {% frobnicate %}\n", "src/a.md");
    expect(err.message).toContain("src/a.md:3");
    expect(err.message).toContain("frobnicate");
    expect(err.message).toContain("plugin_root");
  });

  test("any other {% is an error, even without a closing %}", () => {
    const err = renderError("ok\n{% plugin_root", "src/b.md");
    expect(err.message).toContain("src/b.md:2");
    expect(err.message).toContain("unterminated");
  });

  test("a {%- style variant is rejected", () => {
    expect(renderError("{%- plugin_root %}").message).toContain("src/doc.md:1");
  });

  test("plugin_root with an argument is rejected", () => {
    const err = renderError("x\n{% plugin_root extra %}");
    expect(err.message).toContain("src/doc.md:2");
    expect(err.message).toContain("plugin_root");
  });

  test("cmd without plugin:name is rejected", () => {
    const err = renderError("{% cmd devtask %}");
    expect(err.message).toContain("src/doc.md:1");
    expect(err.message).toContain("<plugin>:<name>");
  });

  test("include without a name is rejected", () => {
    expect(renderError("{% include %}").message).toContain("include");
  });

  test("include name cannot escape the fragment dir", () => {
    // The traversal target exists, so only the name guard can stop the read.
    writeFileSync(join(root, "fragments", "secret.md"), "leaked");
    const err = renderError("{% include ../secret %}");
    expect(err.message).toContain("src/doc.md:1");
    expect(err.message).toContain("include expects one fragment name");
    expect(err.message).not.toContain("leaked");
  });

  test("an unregistered target name is rejected", () => {
    expect(() =>
      renderTemplate("x", {
        target: "nope",
        file: "a.md",
        fragmentsRoot: root,
      }),
    ).toThrow(/unknown target "nope"/);
  });
});

describe("renderTemplate include", () => {
  test("includes a fragment from fragments/<target>/ and renders its tags", () => {
    expect(render("> {% include greeting %}")).toBe(
      "> Hello from $ALPHA_ROOT.",
    );
  });

  test("includes nest", () => {
    expect(render("{% include nested %}")).toBe(
      "outer Hello from $ALPHA_ROOT.",
    );
  });

  test("missing fragment names the fragment path, file and line", () => {
    const err = renderError("a\n{% include absent %}", "src/c.md");
    expect(err.message).toContain("src/c.md:2");
    expect(err.message).toContain(
      join("fragments", "engine-alpha", "absent.md"),
    );
  });

  test("an include cycle is an error", () => {
    expect(renderError("{% include loop-a %}").message).toContain("cycle");
  });

  test("an error inside a fragment names the fragment file and its line", () => {
    const err = renderError("{% include bad %}");
    expect(err.message).toContain(
      join("fragments", "engine-alpha", "bad.md:2"),
    );
    expect(err.message).toContain("nope");
  });
});

describe("registerTarget", () => {
  test("getTarget returns a registered target", () => {
    expect(getTarget("engine-alpha")).toBe(alpha);
  });

  test("re-registering the same definition is a no-op", () => {
    expect(() => registerTarget(alpha)).not.toThrow();
  });

  test("a different definition under a taken name is rejected", () => {
    expect(() => registerTarget({ ...alpha })).toThrow(/already registered/);
  });

  test("the fragment dir must be fragments/<name>", () => {
    expect(() =>
      registerTarget({ ...alpha, name: "engine-beta", fragmentDir: "frags" }),
    ).toThrow(/fragments\/engine-beta/);
  });

  test("the name must be lowercase letters, digits and dashes", () => {
    expect(() =>
      registerTarget({
        ...alpha,
        name: "Bad Name",
        fragmentDir: "fragments/Bad Name",
      }),
    ).toThrow(/name/);
  });

  test("forbidden strings must not include an empty string", () => {
    let err: unknown;
    try {
      registerTarget({
        ...alpha,
        name: "engine-empty-forbidden",
        fragmentDir: "fragments/engine-empty-forbidden",
        forbidden: { strings: ["OK", ""] },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PluginGenError);
    expect((err as PluginGenError).message).toMatch(
      /must not contain an empty string/,
    );
  });

  test("unknown target lists the registered names", () => {
    expect(() => getTarget("missing-target")).toThrow(/engine-alpha/);
  });
});
