import { describe, expect, test } from "bun:test";
import { BROKER_FALLBACK_EXIT, brokerPush } from "./signed-push-client.ts";

interface Call {
  url: string;
  body: Record<string, unknown>;
}

function client(respond: (req: Call) => Response) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const call = { url, body: JSON.parse(String(init.body)) };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const base = { url: "http://127.0.0.1:9/", argv: ["origin", "b"], cwd: "/w" };

describe("brokerPush", () => {
  test("forwards cwd, args, owner and the byte cap; relays the reply", async () => {
    const c = client(() =>
      Response.json({ exitCode: 0, stdout: "done\n", stderr: "" }),
    );
    const r = await brokerPush({
      ...base,
      env: {
        SHIPWRIGHT_GH_OWNER: "acme",
        SHIPWRIGHT_SIGNED_COMMITS_MAX_BYTES: "100",
      },
      fetch: c.fetchFn,
    });
    expect(r).toEqual({ exitCode: 0, stdout: "done\n", stderr: "" });
    expect(c.calls[0]?.url).toBe("http://127.0.0.1:9/_signed-push");
    expect(c.calls[0]?.body).toEqual({
      cwd: "/w",
      args: ["origin", "b"],
      owner: "acme",
      maxBytes: 100,
    });
  });

  test("never sends a token", async () => {
    const c = client(() =>
      Response.json({ exitCode: 0, stdout: "", stderr: "" }),
    );
    await brokerPush({
      ...base,
      env: { GH_TOKEN: "secret-value", GH_TOKEN_FILE: "/f" },
      fetch: c.fetchFn,
    });
    expect(JSON.stringify(c.calls[0]?.body)).not.toContain("secret-value");
  });

  test("relays a refusal's exit code and stderr", async () => {
    const c = client(() =>
      Response.json({ exitCode: 1, stdout: "", stderr: "refusing\n" }),
    );
    const r = await brokerPush({ ...base, env: {}, fetch: c.fetchFn });
    expect(r).toEqual({ exitCode: 1, stdout: "", stderr: "refusing\n" });
  });

  test("maps fallback to the sentinel exit code", async () => {
    const c = client(() =>
      Response.json({ exitCode: 0, stdout: "", stderr: "", fallback: true }),
    );
    const r = await brokerPush({ ...base, env: {}, fetch: c.fetchFn });
    expect(r.exitCode).toBe(BROKER_FALLBACK_EXIT);
  });

  test("transport and HTTP failures exit 1 with a message", async () => {
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const r1 = await brokerPush({ ...base, env: {}, fetch: down });
    expect(r1.exitCode).toBe(1);
    expect(r1.stderr).toContain("not reachable");
    const c = client(() =>
      Response.json({ error: "invalid request" }, { status: 400 }),
    );
    const r2 = await brokerPush({ ...base, env: {}, fetch: c.fetchFn });
    expect(r2.exitCode).toBe(1);
    expect(r2.stderr).toContain("HTTP 400: invalid request");
  });
});
