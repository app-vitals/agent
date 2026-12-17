import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const PRISMA_CLIENT = /(^|\/)prisma\/client\/|(^|\/)prisma-client\.ts$/;

async function loadedModules(entrypoint: string): Promise<string[]> {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, `${entrypoint}.ts`)],
    target: "bun",
    packages: "external",
    metafile: true,
  });
  expect(result.success).toBe(true);
  return Object.keys(result.metafile?.inputs ?? {});
}

describe("admin entrypoint isolation", () => {
  // ./boot and ./services legitimately wire the database; the rest must not.
  for (const entrypoint of ["ui", "openapi", "auth", "testing"]) {
    test(`./${entrypoint} does not load the Prisma client`, async () => {
      const modules = await loadedModules(entrypoint);
      expect(modules.length).toBeGreaterThan(0);
      expect(modules.filter((m) => PRISMA_CLIENT.test(m))).toEqual([]);
    });
  }

  test("./services does load the Prisma client (sanity check for the detector)", async () => {
    const modules = await loadedModules("services");
    expect(modules.some((m) => PRISMA_CLIENT.test(m))).toBe(true);
  });
});
