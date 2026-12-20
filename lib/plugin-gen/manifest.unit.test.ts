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
});
