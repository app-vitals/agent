/**
 * lib/plugin-gen/manifest.ts
 *
 * Schema validation for the generation manifest (default
 * `plugin-src/plugin-gen.json`):
 *
 *   { "mappings": [ { "src": "<dir>", "out": "<dir>", "target": "<name>" } ] }
 *
 * `src` and `out` are directories relative to the repo root; `target` is a
 * registered target name. Unknown keys are errors so typos surface early.
 *
 * Because `generate` removes markdown under `out` that it did not write, an
 * `out` may not be the repo root, overlap any mapping's `src`, contain the
 * manifest directory, or overlap its `fragments/` directory.
 */

import { isAbsolute, normalize, posix } from "node:path";
import { listTargets, PluginGenError } from "./engine.ts";

/** Default manifest location, relative to the repo root. */
export const DEFAULT_MANIFEST_PATH: string = "plugin-src/plugin-gen.json";

/** One source directory rendered for one target into one output directory. */
export interface PluginGenMapping {
  src: string;
  out: string;
  target: string;
}

export interface PluginGenManifest {
  mappings: PluginGenMapping[];
}

const MAPPING_KEYS = ["src", "out", "target"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isContained(p: string): boolean {
  if (isAbsolute(p)) return false;
  const n = normalize(p);
  return n !== ".." && !n.startsWith("../") && !n.startsWith("..\\");
}

/** Posix-normalized form with no trailing slash ("." for the repo root). */
function canonical(p: string): string {
  const n = posix.normalize(p.replace(/\\/g, "/"));
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
}

/** True when `parent` is `child` or one of its ancestors (both canonical). */
function containsPath(parent: string, child: string): boolean {
  return parent === "." || parent === child || child.startsWith(`${parent}/`);
}

function overlaps(a: string, b: string): boolean {
  return containsPath(a, b) || containsPath(b, a);
}

/** Parses and validates manifest JSON. `file` labels every error message. */
export function parseManifest(raw: string, file: string): PluginGenManifest {
  const fail = (msg: string): never => {
    throw new PluginGenError(`${file}: ${msg}`);
  };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return fail(`invalid JSON (${(err as Error).message})`);
  }
  if (!isPlainObject(data)) return fail('expected an object with "mappings"');
  for (const key of Object.keys(data)) {
    if (key !== "mappings") fail(`unknown key "${key}"`);
  }
  const { mappings } = data;
  if (!Array.isArray(mappings) || mappings.length === 0) {
    return fail('"mappings" must be a non-empty array of {src, out, target}');
  }
  const seen = new Map<string, number>();
  const result: PluginGenMapping[] = mappings.map((entry, i) => {
    const at = `mappings[${i}]`;
    if (!isPlainObject(entry)) return fail(`${at} must be an object`);
    for (const key of Object.keys(entry)) {
      if (!(MAPPING_KEYS as readonly string[]).includes(key)) {
        fail(
          `${at}: unknown key "${key}" (allowed: ${MAPPING_KEYS.join(", ")})`,
        );
      }
    }
    for (const key of MAPPING_KEYS) {
      const v = entry[key];
      if (typeof v !== "string" || v.trim() === "") {
        fail(`${at}.${key} must be a non-empty string`);
      }
    }
    const mapping = entry as unknown as PluginGenMapping;
    for (const key of ["src", "out"] as const) {
      if (!isContained(mapping[key])) {
        fail(
          `${at}.${key} must be a relative path inside the repo, got "${mapping[key]}"`,
        );
      }
    }
    if (!listTargets().includes(mapping.target)) {
      fail(
        `${at}.target: unknown target "${mapping.target}"; registered targets: ${listTargets().join(", ") || "(none)"}`,
      );
    }
    const key = `${mapping.target}\0${normalize(mapping.out)}`;
    const prior = seen.get(key);
    if (prior !== undefined) {
      fail(
        `${at} duplicates mappings[${prior}]: both write ${mapping.out} for target ${mapping.target}`,
      );
    }
    seen.set(key, i);
    return { src: mapping.src, out: mapping.out, target: mapping.target };
  });
  const manifestDir = canonical(posix.dirname(file.replace(/\\/g, "/")));
  const fragmentsDir = canonical(posix.join(manifestDir, "fragments"));
  result.forEach((mapping, i) => {
    const at = `mappings[${i}].out`;
    const out = canonical(mapping.out);
    if (out === ".")
      fail(`${at} must not be the repo root, got "${mapping.out}"`);
    result.forEach((other, j) => {
      if (overlaps(out, canonical(other.src))) {
        fail(
          `${at} "${mapping.out}" overlaps mappings[${j}].src "${other.src}"; generate would overwrite or delete source files`,
        );
      }
    });
    if (containsPath(out, manifestDir)) {
      fail(
        `${at} "${mapping.out}" contains the manifest directory ${manifestDir}`,
      );
    }
    if (overlaps(out, fragmentsDir)) {
      fail(
        `${at} "${mapping.out}" overlaps the fragments directory ${fragmentsDir}`,
      );
    }
  });
  return { mappings: result };
}
