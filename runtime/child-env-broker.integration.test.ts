import { afterEach, describe, expect, test } from "bun:test";
import {
  buildChildEnv,
  resetChildEnvWarning,
  setChildEnvBrokerRouting,
} from "@app-vitals/agent-lib/child-env";
import {
  keepCredentialedRoutes,
  toChildEnvRouting,
} from "./credential-broker-routes.ts";

const BASE = {
  PATH: process.env.PATH,
  SHIPWRIGHT_TASK_STORE_URL: "https://ts.example.com",
  SHIPWRIGHT_TASK_STORE_TOKEN: "real-token",
  SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-token",
};

async function printEnv(env: Record<string, string | undefined>) {
  const proc = Bun.spawn(
    [
      "sh",
      "-c",
      'printf "%s|%s|%s" "$SHIPWRIGHT_TASK_STORE_URL" "$SHIPWRIGHT_TASK_STORE_TOKEN" "$SHIPWRIGHT_AGENT_API_KEY"',
    ],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout as ReadableStream).text();
  await proc.exited;
  return out.split("|");
}

describe("child env broker routing in a real child", () => {
  afterEach(() => setChildEnvBrokerRouting(null));

  test("routed agent: spawned child sees broker URL and placeholder tokens", async () => {
    resetChildEnvWarning();
    setChildEnvBrokerRouting(
      toChildEnvRouting(
        [
          {
            name: "task-store",
            upstream: "https://ts.example.com/",
            credentialSource: "agent-env:SHIPWRIGHT_TASK_STORE_TOKEN",
          },
        ],
        3462,
      ),
    );
    // Same call both spawn points make: claude spawner (with extra) and preCheck.
    for (const env of [
      buildChildEnv(BASE, { EXTRA: "1" }),
      buildChildEnv(BASE),
    ]) {
      const [url, token, agentKey] = await printEnv(env);
      expect(url).toBe("http://127.0.0.1:3462/task-store");
      expect(token).toBe("broker-managed");
      expect(agentKey).toBe("tools-token");
    }
  });

  test("credential-less route keeps direct access in a real child", async () => {
    resetChildEnvWarning();
    const routes = [
      {
        name: "task-store",
        upstream: "https://ts.example.com/",
        credentialSource: "agent-env:SHIPWRIGHT_TASK_STORE_TOKEN",
      },
    ];
    for (const [credentialed, redirected] of [
      [new Set<string>(), false],
      [new Set(["task-store"]), true],
    ] as const) {
      setChildEnvBrokerRouting(
        toChildEnvRouting(
          keepCredentialedRoutes(routes, credentialed, () => {}),
          3462,
        ),
      );
      const [url, token] = await printEnv(buildChildEnv(BASE));
      expect(url).toBe(
        redirected
          ? "http://127.0.0.1:3462/task-store"
          : "https://ts.example.com",
      );
      expect(token).toBe(redirected ? "broker-managed" : "real-token");
    }
  });

  test("unrouted agent: child env keeps real values", async () => {
    resetChildEnvWarning();
    const [url, token] = await printEnv(buildChildEnv(BASE));
    expect(url).toBe("https://ts.example.com");
    expect(token).toBe("real-token");
  });
});
