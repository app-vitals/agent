/**
 * admin/src/admin-runtime-graph.unit.test.ts
 * The admin UI, OpenAPI and agents-api module graphs must not load the
 * generated Prisma client at runtime.
 */

import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";

const ENTRIES = [
  "admin-ui.ts",
  "admin-spec.ts",
  "agents-api.ts",
  "openapi-schemas.ts",
];

describe("admin runtime import graph", () => {
  for (const entry of ENTRIES) {
    it(`${entry} bundles no Prisma client`, async () => {
      const result = await Bun.build({
        entrypoints: [resolve(import.meta.dir, entry)],
        target: "bun",
        packages: "external",
        metafile: true,
      });
      expect(result.success).toBe(true);
      const inputs = Object.keys(result.metafile?.inputs ?? {});
      // Guard against a vacuous pass: local sources must be in the graph.
      expect(inputs.some((p) => p.endsWith(entry))).toBe(true);
      const offenders = inputs.filter(
        (p) => p.includes("prisma/client") || p.includes("@prisma/client"),
      );
      expect(offenders).toEqual([]);
    });
  }
});
