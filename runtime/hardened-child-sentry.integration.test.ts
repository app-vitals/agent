/**
 * Integration: a thrown startup error in each child reaches Sentry. Each main
 * runs as a process with a DSN pointing at a local fake ingest server.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
});

async function runChild(
  main: string,
  handoff: string | ((ingestPort: number) => string),
) {
  const bodies: string[] = [];
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      bodies.push(await req.text());
      return Response.json({ id: "x" });
    },
  });
  stop = () => void srv.stop(true);
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, main)], {
    env: {
      PATH: process.env.PATH ?? "",
      SENTRY_DSN: `http://pubkey@127.0.0.1:${srv.port}/1`,
      SENTRY_ENVIRONMENT: "integration",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  proc.stdin.write(
    typeof handoff === "string" ? handoff : handoff(srv.port as number),
  );
  await proc.stdin.end();
  const code = await proc.exited;
  return { code, body: bodies.join("\n") };
}

describe("child Sentry reporting", () => {
  for (const [main, service] of [
    ["credential-broker-main.ts", "credential-broker"],
    ["mcp-proxy-main.ts", "mcp-proxy"],
  ] as const) {
    it(`${service}: a startup failure is captured, tagged and secret-free`, async () => {
      const { code, body } = await runChild(
        main,
        // A malformed handoff makes startup throw before anything is served.
        `{"apiKey":"int-secret-key-77"
`,
      );
      expect(code).toBe(1);
      expect(body).toContain(service);
      expect(body).toContain("integration");
      expect(body).not.toContain("int-secret-key-77");
      expect(body).not.toContain("PATH");
    });
  }

  it("credential-broker: a start failure after a valid handoff is tagged with the agent id, not the key", async () => {
    const { code, body } = await runChild(
      "credential-broker-main.ts",
      // Valid handoff; start then fails binding a port already taken by the
      // ingest server, after the agent id has been tagged. apiUrl is a closed
      // port so the key is never sent anywhere.
      (ingestPort) =>
        `${JSON.stringify({
          apiUrl: "http://127.0.0.1:1",
          agentId: "agent-int-1",
          agentName: "Int Agent One",
          accountId: "acct-int-1",
          apiKey: "int-secret-key-77",
          port: ingestPort,
        })}\n`,
    );
    expect(code).toBe(1);
    expect(body).toContain("credential-broker");
    expect(body).toContain("agent-int-1");
    expect(body).toContain('"agent_name":"Int Agent One"');
    expect(body).toContain('"account_id":"acct-int-1"');
    expect(body).not.toContain("int-secret-key-77");
  });

  it("mcp-proxy: a start failure after a valid handoff is tagged with the agent id, not the key", async () => {
    const { code, body } = await runChild(
      "mcp-proxy-main.ts",
      // startProxy swallows registry fetch failures and binds port 0, so a
      // closed apiUrl alone does not fail it. The agent id ends in a lone
      // surrogate: parseHandoff accepts it, then building the registry URL
      // (encodeURIComponent) throws, after the agent id has been tagged.
      // apiUrl is a closed port so the key is never sent anywhere.
      () =>
        `${JSON.stringify({
          apiUrl: "http://127.0.0.1:1",
          agentId: "agent-int-2\uD800",
          agentName: "Int Agent Two",
          accountId: "acct-int-2",
          apiKey: "int-secret-key-77",
        })}\n`,
    );
    expect(code).toBe(1);
    expect(body).toContain("mcp-proxy");
    expect(body).toContain("agent-int-2");
    expect(body).toContain('"agent_name":"Int Agent Two"');
    expect(body).toContain('"account_id":"acct-int-2"');
    expect(body).not.toContain("int-secret-key-77");
  });
});
