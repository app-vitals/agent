/**
 * admin/src/service-images.smoke.test.ts
 * Starts the Postgres-compatible service image under the pod hardening the
 * renderer emits (uid 10001, read-only root, all capabilities dropped) and
 * checks it becomes ready and has the extensions. Needs docker and network
 * access to the image; set SERVICE_IMAGE_SMOKE=1 to run, otherwise skipped.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { renderServiceEnvironment } from "./service-manifests.ts";

const IMAGE = "timescale/timescaledb-ha:pg17";
const enabled = process.env.SERVICE_IMAGE_SMOKE === "1";
const name = `svc-smoke-${randomBytes(4).toString("hex")}`;
const PASSWORD = randomBytes(8).toString("hex");

function docker(args: string[]): { code: number; out: string } {
  const r = Bun.spawnSync(["docker", ...args]);
  return {
    code: r.exitCode,
    out: `${r.stdout.toString()}${r.stderr.toString()}`,
  };
}

function runArgs(): string[] {
  const rendered = renderServiceEnvironment({
    agent: { id: "smoke", namespace: "smoke", tenant: false },
    services: [
      {
        name: "db",
        image: IMAGE,
        environment: {},
        ports: [],
        volumes: [],
      },
    ],
    resources: {
      cpuRequest: "100m",
      cpuLimit: "1",
      memoryRequest: "256Mi",
      memoryLimit: "1Gi",
      ephemeralStorage: "2Gi",
    },
    credentialGenerator: { generate: () => PASSWORD },
    agentCredentials: [],
  });
  const pod = rendered.deployments[0]?.spec.template.spec;
  const container = pod?.containers[0];
  if (!pod || !container) throw new Error("no deployment rendered");
  const args = [
    "run",
    "-d",
    "--name",
    name,
    "--user",
    "10001:10001",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
  ];
  for (const m of container.volumeMounts ?? [])
    args.push("--tmpfs", `${m.mountPath}:rw,uid=10001,gid=10001,mode=0770`);
  for (const e of container.env ?? []) {
    // The credential is injected from a Secret in the cluster.
    const value = "value" in e ? e.value : PASSWORD;
    args.push("-e", `${e.name}=${value}`);
  }
  args.push(IMAGE);
  return args;
}

function psql(sql: string): { code: number; out: string } {
  return docker(["exec", name, "psql", "-U", "postgres", "-tAc", sql]);
}

afterAll(() => {
  if (enabled) docker(["rm", "-f", name]);
});

describe.skipIf(!enabled)("timescaledb-ha service image", () => {
  it("starts non-root with a read-only root and supports the extensions", async () => {
    const started = docker(runArgs());
    expect(started.code).toBe(0);

    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      ready = docker(["exec", name, "pg_isready", "-U", "postgres"]).code === 0;
      if (!ready) await Bun.sleep(2000);
    }
    expect(ready).toBe(true);

    for (const ext of ["timescaledb", "vector", "vectorscale"]) {
      const sql = ext === "vectorscale" ? `${ext} CASCADE` : ext;
      expect(psql(`CREATE EXTENSION IF NOT EXISTS ${sql}`).code).toBe(0);
    }
  }, 180_000);
});

/**
 * A second image, neither Postgres nor Redis, configured with only its
 * services block: starts under the rendered hardening and answers a query.
 */
describe.skipIf(!enabled)(
  "mysql service image from configuration alone",
  () => {
    const mysqlName = `${name}-mysql`;
    afterAll(() => {
      docker(["rm", "-f", mysqlName]);
    });

    it("starts non-root with a read-only root", async () => {
      const rendered = renderServiceEnvironment({
        agent: { id: "smoke", namespace: "smoke", tenant: false },
        services: [
          {
            name: "mysql",
            image: "mysql:8",
            environment: {},
            ports: ["3306"],
            volumes: [
              {
                name: "data",
                target: "/var/lib/mysql",
                readOnly: false,
                storage: "ephemeral",
              },
              {
                name: "run",
                target: "/var/run/mysqld",
                readOnly: false,
                storage: "ephemeral",
              },
            ],
            user: "999:999",
            credentialEnv: ["MYSQL_ROOT_PASSWORD"],
          },
        ],
        resources: {
          cpuRequest: "100m",
          cpuLimit: "1",
          memoryRequest: "256Mi",
          memoryLimit: "1Gi",
          ephemeralStorage: "2Gi",
        },
        credentialGenerator: { generate: () => PASSWORD },
        agentCredentials: [],
      });
      const container =
        rendered.deployments[0]?.spec.template.spec.containers[0];
      if (!container) throw new Error("no deployment rendered");
      const args = [
        "run",
        "-d",
        "--name",
        mysqlName,
        "--user",
        "999:999",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
      ];
      for (const m of container.volumeMounts ?? [])
        args.push("--tmpfs", `${m.mountPath}:rw,uid=999,gid=999,mode=0770`);
      for (const e of container.env ?? []) {
        const value = "value" in e ? e.value : PASSWORD;
        args.push("-e", `${e.name}=${value}`);
      }
      args.push("mysql:8");
      expect(docker(args).code).toBe(0);

      let ready = false;
      for (let i = 0; i < 60 && !ready; i++) {
        ready =
          docker(["exec", mysqlName, "mysqladmin", `-p${PASSWORD}`, "ping"])
            .code === 0;
        if (!ready) await Bun.sleep(2000);
      }
      expect(ready).toBe(true);
    }, 180_000);
  },
);
