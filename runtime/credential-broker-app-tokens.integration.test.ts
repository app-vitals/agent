/**
 * Integration: GitHub App tokens reach the real broker child (started by
 * CredentialBrokerSupervisor) over its stdin and are used per owner for a
 * `git` route with the `github-app` source. A refreshed token replaces the
 * old one without a restart, and a restarted broker gets the latest tokens in
 * its handoff. Fake admin and fake upstream; no token ever touches disk.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { gitBasicAuth } from "./credential-broker-git.ts";
import { CredentialBrokerSupervisor } from "./credential-broker-supervisor.ts";

const AGENT_ID = "app-token-agent";
const KEY = "it-fake-runtime-key-5a1f";
const TOKEN_ACME = "it-fake-acme-token-61";
const TOKEN_BETA = "it-fake-beta-token-72";
const TOKEN_ACME_2 = "it-fake-acme-token-83";

let admin: ReturnType<typeof Bun.serve>;
let upstream: ReturnType<typeof Bun.serve>;
let sup: CredentialBrokerSupervisor;
let seen: Array<{ path: string; auth: string | null }>;

beforeEach(() => {
  seen = [];
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      seen.push({
        path: new URL(req.url).pathname,
        auth: req.headers.get("authorization"),
      });
      return new Response("ok");
    },
  });
  const route = {
    id: "g1",
    name: "git",
    kind: "git",
    upstream: `http://127.0.0.1:${upstream.port}`,
    policy: { methods: ["*"], paths: ["/acme/**", "/beta/**", "/gamma/**"] },
    credential: { source: "github-app", value: null },
  };
  admin = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) {
        return new Response("{}", { status: 403 });
      }
      const path = new URL(req.url).pathname;
      if (path.endsWith("/credential-routes/resolved")) {
        return Response.json({ routes: [route] });
      }
      return Response.json({
        routes: [
          {
            name: "git",
            kind: "git",
            enabled: true,
            credentialSource: "github-app",
          },
        ],
      });
    },
  });
  sup = new CredentialBrokerSupervisor({
    apiUrl: `http://127.0.0.1:${admin.port}`,
    agentId: AGENT_ID,
    apiKey: KEY,
    port: 0,
    log: () => {},
  });
});

afterEach(async () => {
  await sup.stop();
  admin.stop(true);
  upstream.stop(true);
});

const get = (repo: string) =>
  fetch(
    `http://127.0.0.1:${sup.port}/git/${repo}/info/refs?service=git-upload-pack`,
  );

describe("GitHub App tokens in broker memory", () => {
  it("selects the token by owner and applies a refresh without a restart", async () => {
    await sup.start();
    // Nothing minted yet: the route is unavailable, never unauthenticated.
    expect((await get("acme/app.git")).status).toBe(503);

    sup.setAppTokens({
      defaultToken: TOKEN_ACME,
      ownerTokens: { acme: TOKEN_ACME, beta: TOKEN_BETA },
    });
    // The line is async: wait for the broker to apply it.
    for (
      let i = 0;
      i < 100 && (await get("acme/app.git")).status !== 200;
      i++
    ) {
      await Bun.sleep(20);
    }
    expect((await get("beta/lib.git")).status).toBe(200);
    expect(seen.at(-1)).toEqual({
      path: "/beta/lib.git/info/refs",
      auth: gitBasicAuth(TOKEN_BETA),
    });
    expect((await get("gamma/x.git")).status).toBe(503);

    const pid = sup.pid;
    sup.setAppTokens({ ownerTokens: { acme: TOKEN_ACME_2, beta: TOKEN_BETA } });
    for (let i = 0; i < 100; i++) {
      await get("acme/app.git");
      if (seen.at(-1)?.auth === gitBasicAuth(TOKEN_ACME_2)) break;
      await Bun.sleep(20);
    }
    expect(seen.at(-1)?.auth).toBe(gitBasicAuth(TOKEN_ACME_2));
    expect(sup.pid).toBe(pid);
  });

  it("hands the latest tokens to a broker started after they were minted", async () => {
    sup.setAppTokens({ ownerTokens: { acme: TOKEN_ACME } });
    await sup.start();
    expect((await get("acme/app.git")).status).toBe(200);
    expect(seen.at(-1)?.auth).toBe(gitBasicAuth(TOKEN_ACME));
  });
});
