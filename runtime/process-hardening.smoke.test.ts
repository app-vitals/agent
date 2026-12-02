/**
 * Real-kernel smoke: a same-uid child of a non-dumpable parent cannot read
 * /proc/<ppid>/environ or list /proc/<ppid>/fd; with a dumpable parent it can.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const PARENT = `
import { makeProcessNonDumpable } from ${JSON.stringify(join(import.meta.dir, "process-hardening.ts"))};
if (process.env.HARDEN === "1") makeProcessNonDumpable();
const child = Bun.spawnSync(["bun", "-e", \`
  const fs = require("node:fs");
  const p = process.ppid;
  const t = (f) => { try { f(); return "ok"; } catch (e) { return e.code; } };
  console.log(JSON.stringify({
    environ: t(() => fs.readFileSync("/proc/" + p + "/environ")),
    fd: t(() => fs.readdirSync("/proc/" + p + "/fd")),
  }));
\`]);
process.stdout.write(child.stdout.toString());
`;

function run(harden: boolean): { environ: string; fd: string } {
  const r = Bun.spawnSync(["bun", "-e", PARENT], {
    env: { ...process.env, HARDEN: harden ? "1" : "0" },
  });
  return JSON.parse(r.stdout.toString().trim());
}

describe.skipIf(process.platform !== "linux")("non-dumpable parent", () => {
  test("child is denied /proc/<ppid>/environ and fd", () => {
    expect(run(true)).toEqual({ environ: "EACCES", fd: "EACCES" });
  });
  test("control: dumpable parent is readable", () => {
    expect(run(false)).toEqual({ environ: "ok", fd: "ok" });
  });
});
