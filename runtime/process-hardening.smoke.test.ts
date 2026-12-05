/**
 * Real-kernel smoke: a same-uid child of a non-dumpable parent cannot read
 * /proc/<ppid>/environ or list /proc/<ppid>/fd; with a dumpable parent it can.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const PARENT = `
import { makeProcessNonDumpable } from ${JSON.stringify(join(import.meta.dir, "process-hardening.ts"))};
if (process.env.HARDEN === "1") makeProcessNonDumpable();
if (process.env.HARDEN === "boot") {
  // Hardening must come from startAgent itself, not the entrypoint.
  const { startAgent } = await import(${JSON.stringify(join(import.meta.dir, "boot.ts"))});
  startAgent([]).catch(() => {});
  await Bun.sleep(300);
}
const child = Bun.spawnSync(["bun", "-e", \`
  const fs = require("node:fs");
  const p = process.ppid;
  const t = (f) => { try { f(); return "ok"; } catch (e) { return e.code; } };
  console.log(JSON.stringify({
    environ: t(() => fs.readFileSync("/proc/" + p + "/environ")),
    fd: t(() => fs.readdirSync("/proc/" + p + "/fd")),
  }));
\`]);
process.stdout.write("\\n" + child.stdout.toString());
process.exit(0); // startAgent leaves servers running
`;

function run(harden: boolean | "boot"): { environ: string; fd: string } {
  const r = Bun.spawnSync(["bun", "-e", PARENT], {
    env: {
      ...process.env,
      HARDEN: harden === "boot" ? "boot" : harden ? "1" : "0",
      AGENT_HOME: "/tmp/ph-smoke-home",
    },
  });
  return JSON.parse(r.stdout.toString().trim().split("\n").pop() ?? "");
}

describe.skipIf(process.platform !== "linux")("non-dumpable parent", () => {
  test("child is denied /proc/<ppid>/environ and fd", () => {
    expect(run(true)).toEqual({ environ: "EACCES", fd: "EACCES" });
  });
  test("process started through startAgent is non-dumpable", () => {
    expect(run("boot")).toEqual({ environ: "EACCES", fd: "EACCES" });
  });
  test("control: dumpable parent is readable", () => {
    expect(run(false)).toEqual({ environ: "ok", fd: "ok" });
  });
});
