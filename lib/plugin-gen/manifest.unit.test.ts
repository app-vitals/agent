/**
 * lib/plugin-gen/manifest.unit.test.ts
 *
 * Unit tests for manifest schema validation.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { registerTarget } from "./engine.ts";
import { parseManifest } from "./manifest.ts";

const FILE = "plugin-src/plugin-gen.json";

beforeAll(() => {
  registerTarget({
    name: "manifest-alpha",
    tokens: {
      pluginRoot: "R",
      configDir: "C",
      command: (p, n) => `${p}.${n}`,
    },
    mapPath: (p) => p,
    fragmentDir: "fragments/manifest-alpha",
  });
});

function parseError(raw: string): string {
  try {
    parseManifest(raw, FILE);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected parseManifest to throw");
}

describe("parseManifest", () => {
  test("accepts a valid manifest", () => {
    const manifest = parseManifest(
      JSON.stringify({
        mappings: [
          {
            src: "plugin-src/demo",
            out: "plugins/demo",
            target: "manifest-alpha",
          },
        ],
      }),
      FILE,
    );
    expect(manifest.mappings).toEqual([
      { src: "plugin-src/demo", out: "plugins/demo", target: "manifest-alpha" },
    ]);
  });

  test("invalid JSON names the manifest file", () => {
    expect(parseError("{ nope")).toContain(`${FILE}: invalid JSON`);
  });

  test("a non-object top level is rejected", () => {
    expect(parseError("[]")).toContain(`${FILE}: expected an object`);
  });

  test("missing mappings is rejected", () => {
    expect(parseError("{}")).toContain('"mappings" must be a non-empty array');
  });

  test("an empty mappings array is rejected", () => {
    expect(parseError('{"mappings": []}')).toContain(
      '"mappings" must be a non-empty array',
    );
  });

  test("an unknown top-level key is rejected", () => {
    expect(
      parseError(
        '{"mappings": [{"src":"a","out":"b","target":"manifest-alpha"}], "extra": 1}',
      ),
    ).toContain('unknown key "extra"');
  });

  test("a mapping missing a field names the index and field", () => {
    expect(
      parseError('{"mappings": [{"src":"a","target":"manifest-alpha"}]}'),
    ).toContain("mappings[0].out must be a non-empty string");
  });

  test("a mapping that is not an object is rejected", () => {
    expect(parseError('{"mappings": ["a"]}')).toContain(
      "mappings[0] must be an object",
    );
  });

  test("an unknown mapping key is rejected", () => {
    expect(
      parseError(
        '{"mappings": [{"src":"a","out":"b","target":"manifest-alpha","x":1}]}',
      ),
    ).toContain('mappings[0]: unknown key "x"');
  });

  test("an unregistered target is rejected with the known names", () => {
    const msg = parseError(
      '{"mappings": [{"src":"a","out":"b","target":"ghost"}]}',
    );
    expect(msg).toContain('mappings[0].target: unknown target "ghost"');
    expect(msg).toContain("manifest-alpha");
  });

  test("an absolute path is rejected", () => {
    expect(
      parseError(
        '{"mappings": [{"src":"/etc","out":"b","target":"manifest-alpha"}]}',
      ),
    ).toContain("mappings[0].src must be a relative path");
  });

  test("a path escaping the root is rejected", () => {
    expect(
      parseError(
        '{"mappings": [{"src":"a","out":"../b","target":"manifest-alpha"}]}',
      ),
    ).toContain("mappings[0].out must be a relative path");
  });

  test("two mappings writing the same output for the same target are rejected", () => {
    const msg = parseError(
      JSON.stringify({
        mappings: [
          { src: "a", out: "o", target: "manifest-alpha" },
          { src: "b", out: "o", target: "manifest-alpha" },
        ],
      }),
    );
    expect(msg).toContain("mappings[1]");
    expect(msg).toContain("duplicates mappings[0]");
  });

  const one = (src: string, out: string): string =>
    JSON.stringify({ mappings: [{ src, out, target: "manifest-alpha" }] });

  test("an out equal to its src is rejected", () => {
    expect(parseError(one("plugin-src/demo", "plugin-src/demo/"))).toContain(
      'mappings[0].out "plugin-src/demo/" overlaps mappings[0].src',
    );
  });

  test("an out containing its src is rejected", () => {
    expect(parseError(one("plugins/demo-src", "plugins"))).toContain(
      'mappings[0].out "plugins" overlaps mappings[0].src',
    );
  });

  test("an out inside its src is rejected", () => {
    expect(parseError(one("plugin-src/demo", "plugin-src/demo/out"))).toContain(
      "overlaps mappings[0].src",
    );
  });

  test("an out of . is rejected", () => {
    expect(parseError(one("plugin-src/demo", "."))).toContain(
      'mappings[0].out must not be the repo root, got "."',
    );
    expect(parseError(one("plugin-src/demo", "./"))).toContain(
      "must not be the repo root",
    );
  });

  test("an out containing the manifest directory is rejected", () => {
    expect(parseError(one("src/demo", "plugin-src"))).toContain(
      'mappings[0].out "plugin-src" contains the manifest directory plugin-src',
    );
  });

  test("an out overlapping the fragments directory is rejected", () => {
    expect(
      parseError(one("src/demo", "plugin-src/fragments/manifest-alpha")),
    ).toContain("overlaps the fragments directory plugin-src/fragments");
  });

  test("an out overlapping another mapping's src is rejected", () => {
    const msg = parseError(
      JSON.stringify({
        mappings: [
          { src: "plugin-src/a", out: "plugins", target: "manifest-alpha" },
          { src: "plugins/b-src", out: "out/b", target: "manifest-alpha" },
        ],
      }),
    );
    expect(msg).toContain('mappings[0].out "plugins" overlaps mappings[1].src');
  });

  test("sibling src and out directories are accepted", () => {
    const manifest = parseManifest(
      JSON.stringify({
        mappings: [
          {
            src: "plugin-src/demo",
            out: "plugin-srcx/demo",
            target: "manifest-alpha",
          },
          {
            src: "plugin-src/other",
            out: "plugins/other",
            target: "manifest-alpha",
          },
        ],
      }),
      FILE,
    );
    expect(manifest.mappings.map((m) => m.out)).toEqual([
      "plugin-srcx/demo",
      "plugins/other",
    ]);
  });
});
