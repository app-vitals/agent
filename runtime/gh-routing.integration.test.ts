/**
 * Integration (CREDENTIAL-HIDING-12.4): the generated `gh` and `git` routes of
 * an App agent with two orgs, served by the real broker (startBroker, the
 * broker child's composition) from a fake admin, with the GitHub API and the
 * git host replaced by local servers. The runtime side follows the sync in
 * boot.ts: it reads the route list, asks the broker which routes it can
 * serve, and applies the gh routing and the git rewrite.
 *
 * With the group on and no token file anywhere, the real `gh` works in a
 * model session through both spawn paths (the claude spawner and a cron
 * preCheck) holding only a placeholder token, with no `-R` and no
 * SHIPWRIGHT_GH_OWNER; the runtime's own gh helpers, `gh repo clone` and git
 * work too. With the group off nothing changes.
 * Skipped when not on Linux or when no real `gh` is installed.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateGhCredentialRoute,
  generateGitCredentialRoute,
} from "@app-vitals/agent-admin/default-credential-routes";
import {
  BROKER_PLACEHOLDER_TOKEN,
  setChildEnvGhRouting,
} from "@app-vitals/agent-lib/child-env";
import { createRunClaude } from "./claude.ts";
import { handleCronRequest } from "./cron-handler.ts";
import { startBroker } from "./credential-broker-child.ts";
import { resolveGhBinary } from "./credential-broker-gh.ts";
import {
  applyGitBrokerRewrite,
  gitBasicAuth,
} from "./credential-broker-git.ts";
import {
  fetchCredentialedRouteNames,
  keepCredentialedRoutes,
  listEnabledCredentialRoutes,
} from "./credential-broker-routes.ts";
import { ghGraphql, ghJson } from "./gh-helpers.ts";
import { applyGhRouting, GH_CONFIG_FILE } from "./gh-routing.ts";
import { makeCloneRepo } from "./sync-config-clone.ts";

const ACME = "it-fake-acme-install-token-71c4";
const GLOBEX = "it-fake-globex-install-token-5d2e";
const LOGIN_OF: Record<string, string> = {
  [ACME]: "acme-bot",
  [GLOBEX]: "globex-bot",
};

const realGh = resolveGhBinary(process.env.PATH ?? "");
const SCRIPTS_BIN = join(import.meta.dir, "..", "scripts", "bin");

function pkt(s: string): string {
  return (s.length + 4).toString(16).padStart(4, "0") + s;
}

describe.skipIf(process.platform !== "linux" || realGh === null)(
  "gh routed through the broker socket, token files absent",
  () => {
    let root: string;
    let work: string;
    let sockPath: string;
    let configDir: string;
    let api: ReturnType<typeof Bun.serve>;
    let gitHost: ReturnType<typeof Bun.serve>;
    let admin: ReturnType<typeof Bun.serve>;
    let running: Awaited<ReturnType<typeof startBroker>>;
    const apiSeen: Array<{ path: string; authorization: string | null }> = [];
    const savedEnv = new Map<string, string | undefined>();
    const brokerOptions = () => ({
      apiUrl: `http://127.0.0.1:${admin.port}`,
      agentId: "a1",
      apiKey: "it-fake-runtime-key",
    });

    function setEnv(key: string, value: string | undefined) {
      if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }

    /** The runtime's sync (boot.ts syncCredentialBroker), group on or off. */
    async function sync(groupOn: boolean) {
      const port = running.port;
      const credentialed = await fetchCredentialedRouteNames(port);
      const enabled = groupOn
        ? await listEnabledCredentialRoutes(brokerOptions())
        : [];
      const served = (kind: string) =>
        keepCredentialedRoutes(
          enabled.filter((r) => r.kind === kind),
          credentialed as ReadonlySet<string>,
          () => {},
        )[0];
      applyGhRouting({
        routeName: served("gh")?.name ?? null,
        port: groupOn ? port : null,
        configDir,
        socketPath: sockPath,
      });
      applyGitBrokerRewrite({
        routeName: served("git")?.name ?? null,
        port: groupOn ? port : null,
        state: { applied: null, swept: true },
        spawnSync: (cmd, args) => {
          const r = Bun.spawnSync([cmd, ...args], { env: process.env });
          return { status: r.exitCode, stdout: r.stdout.toString() };
        },
      });
    }

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), "gh-routing-it-"));
      const home = join(root, "home");
      work = join(root, "work");
      sockPath = join(root, "run", "gh.sock");
      configDir = join(root, "gh-config");
      mkdirSync(home);
      mkdirSync(work);
      const gitConfig = join(home, "gitconfig");
      writeFileSync(
        gitConfig,
        "[user]\n\tname = T\n\temail = t@example.test\n[init]\n\tdefaultBranch = main\n",
      );

      // A bare repo behind the fake git host, with one commit.
      const bare = join(root, "acme-app.git");
      const seed = join(root, "seed");
      const plain = { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
      const git = (cwd: string, ...args: string[]) =>
        Bun.spawnSync(["git", ...args], {
          cwd,
          env: { PATH: process.env.PATH ?? "", HOME: home, ...plain },
        });
      git(root, "init", "--bare", "-b", "main", bare);
      mkdirSync(seed);
      git(seed, "init", "-b", "main");
      writeFileSync(join(seed, "a.txt"), "hello\n");
      git(seed, "add", ".");
      git(seed, "commit", "-m", "one");
      git(seed, "push", bare, "main");
      // The checkout the model works in: gh finds the repo from its remote.
      git(work, "init", "-b", "main");
      git(work, "remote", "add", "origin", "https://github.com/acme/app.git");

      api = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const path = new URL(req.url).pathname;
          const authorization = req.headers.get("authorization");
          apiSeen.push({ path, authorization });
          const token = (authorization ?? "").replace(/^token /, "");
          const login = LOGIN_OF[token];
          if (!login) {
            return Response.json(
              { message: "Bad credentials" },
              { status: 401 },
            );
          }
          if (path === "/user") return Response.json({ login });
          if (path === "/graphql") {
            const body = await req.text();
            if (/viewer\s*\{/.test(body)) {
              return Response.json({ data: { viewer: { login } } });
            }
            if (body.includes("RepositoryInfo")) {
              return Response.json({
                data: {
                  repository: {
                    id: "R_1",
                    name: "app",
                    owner: { login: "acme" },
                    hasIssuesEnabled: true,
                    description: "",
                    viewerPermission: "READ",
                    defaultBranchRef: { name: "main" },
                    isPrivate: false,
                    isFork: false,
                    parent: null,
                  },
                },
              });
            }
            return Response.json({
              data: {
                repository: {
                  pullRequests: {
                    totalCount: 1,
                    nodes: [{ number: 7 }],
                    pageInfo: { hasNextPage: false, endCursor: "" },
                  },
                },
              },
            });
          }
          return Response.json({ message: "Not Found" }, { status: 404 });
        },
      });

      gitHost = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          if (req.headers.get("authorization") !== gitBasicAuth(ACME)) {
            return new Response("no", {
              status: 401,
              headers: { "www-authenticate": 'Basic realm="x"' },
            });
          }
          const u = new URL(req.url);
          const m = u.pathname.match(
            /^\/acme\/app(?:\.git)?\/(info\/refs|git-upload-pack)$/,
          );
          if (!m) return new Response("nf", { status: 404 });
          if (m[1] === "info/refs") {
            const service = u.searchParams.get("service") ?? "";
            const refs = Bun.spawnSync(
              [
                "git",
                "upload-pack",
                "--stateless-rpc",
                "--advertise-refs",
                bare,
              ],
              { env: process.env },
            ).stdout;
            const head = Buffer.from(`${pkt(`# service=${service}\n`)}0000`);
            return new Response(
              Buffer.concat([head, refs]) as unknown as BodyInit,
              {
                headers: {
                  "content-type": `application/x-${service}-advertisement`,
                },
              },
            );
          }
          let body = new Uint8Array(await req.arrayBuffer());
          if (req.headers.get("content-encoding") === "gzip") {
            body = Bun.gunzipSync(body);
          }
          const proc = Bun.spawn(
            ["git", "upload-pack", "--stateless-rpc", bare],
            { stdin: body, stdout: "pipe", stderr: "ignore" },
          );
          const out = new Uint8Array(
            await new Response(proc.stdout).arrayBuffer(),
          );
          await proc.exited;
          return new Response(out as unknown as BodyInit, {
            headers: { "content-type": "application/x-git-upload-pack-result" },
          });
        },
      });

      // The routes the admin generates for an App agent with the gh and git
      // groups on; only the git upstream is pointed at the local host.
      const gitRoute = generateGitCredentialRoute({
        repos: ["acme/app"],
        hasGitHubApp: true,
      });
      const ghRoute = generateGhCredentialRoute({ hasGitHubApp: true });
      if (!gitRoute) throw new Error("expected a generated git route");
      const masked = [gitRoute, ghRoute].map((r, i) => ({
        id: `platform:${r.name}`,
        agentId: "a1",
        name: r.name,
        kind: r.kind,
        upstream:
          r.kind === "git" ? `http://127.0.0.1:${gitHost.port}` : r.upstream,
        credentialSource: r.credentialSource,
        enabled: true,
        policy: r.policy,
        order: i,
      }));
      admin = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === "/agents/a1/credential-routes") {
            return Response.json({ routes: masked });
          }
          if (path === "/agents/a1/credential-routes/resolved") {
            return Response.json({
              routes: masked.map((r) => ({
                ...r,
                credential: { source: "github-app", value: null },
              })),
            });
          }
          return new Response("nf", { status: 404 });
        },
      });

      // The broker as its child process builds it, over the App tokens the
      // runtime publishes; GitHub's API host is the only thing redirected.
      running = await startBroker(
        {
          ...brokerOptions(),
          port: 0,
          ghSocketPath: sockPath,
          workspaceDir: work,
          appTokens: { ownerTokens: { acme: ACME, globex: GLOBEX } },
        },
        {
          fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            return fetch(
              url.replace(
                "https://api.github.com",
                `http://127.0.0.1:${api.port}`,
              ),
              init,
            );
          }) as typeof fetch,
          write: () => {},
          log: () => {},
        },
      );

      // The runtime process as production leaves it for a routed agent: a
      // token-file path that has no file, no real GH_TOKEN, the tools key.
      setEnv("HOME", home);
      setEnv("PATH", `${SCRIPTS_BIN}:${process.env.PATH ?? ""}`);
      setEnv("GIT_CONFIG_GLOBAL", gitConfig);
      setEnv("GIT_CONFIG_NOSYSTEM", "1");
      setEnv("GIT_TERMINAL_PROMPT", "0");
      setEnv("GH_PROMPT_DISABLED", "1");
      setEnv("GH_NO_UPDATE_NOTIFIER", "1");
      setEnv("NO_COLOR", "1");
      setEnv("GH_TOKEN", undefined);
      setEnv("GH_CONFIG_DIR", undefined);
      setEnv("GH_TOKEN_FILE", join(root, "missing", "gh-token"));
      setEnv("SHIPWRIGHT_GH_OWNER", undefined);
      setEnv("SHIPWRIGHT_GH_BROKER_URL", undefined);
      setEnv("SHIPWRIGHT_AGENT_TOOLS_API_KEY", "it-fake-tools-key");
      await sync(true);
    });

    afterAll(async () => {
      setChildEnvGhRouting(null);
      await running?.close();
      api?.stop(true);
      gitHost?.stop(true);
      admin?.stop(true);
      for (const [k, v] of savedEnv) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(root, { recursive: true, force: true });
    });

    /** Runs a model session whose "claude" is a shell script (claude spawn path). */
    async function sessionRuns(script: string): Promise<string> {
      const out = join(root, `session-${Math.random().toString(36).slice(2)}`);
      const runClaude = createRunClaude(
        ((cmd: string[], opts: Parameters<typeof Bun.spawn>[1]) =>
          Bun.spawn(
            [
              "sh",
              "-c",
              `{ ${script}\n} > ${out} 2>&1; printf '%s\\n' '{"type":"result","result":"ok","session_id":"s1","is_error":false}'`,
            ],
            opts,
          )) as unknown as typeof Bun.spawn,
        undefined,
        "test-model",
        work,
      );
      await runClaude("go", "k1");
      return readFileSync(out, "utf8");
    }

    /** Runs a cron preCheck script (the preCheck spawn path); returns the prompt. */
    async function preCheckRuns(source: string): Promise<string> {
      const script = join(
        root,
        `precheck-${Math.random().toString(36).slice(2)}.ts`,
      );
      writeFileSync(script, source);
      let prompt = "";
      await handleCronRequest(
        { jobId: "j1", prompt: "check", silent: true, preCheck: script },
        {
          slack: undefined,
          workspace: work,
          runner: async (message: string) => {
            prompt = message;
            return { result: "ok", sessionId: "s", usage: undefined } as never;
          },
        } as never,
      );
      return prompt;
    }

    const PR_LIST = `gh pr list --json number`;

    it("model session: gh works with a placeholder, no -R and no owner hint", async () => {
      const out = await sessionRuns(
        `echo "token=$GH_TOKEN file=\${GH_TOKEN_FILE:-none} owner=\${SHIPWRIGHT_GH_OWNER:-none}"; ${PR_LIST}`,
      );
      expect(out).toContain(
        `token=${BROKER_PLACEHOLDER_TOKEN} file=none owner=none`,
      );
      expect(out).toContain('"number":7');
      const graphql = apiSeen.filter((s) => s.path === "/graphql").at(-1);
      expect(graphql?.authorization).toBe(`token ${ACME}`);
      expect(out).not.toContain(ACME);
      expect(out).not.toContain(GLOBEX);
    });

    it("model session: an explicit org override picks that org's token", async () => {
      const out = await sessionRuns(
        `GH_TOKEN=broker-managed:globex gh api user --jq .login`,
      );
      expect(out.trim()).toBe("globex-bot");
    });

    it("preCheck: gh works with a placeholder through the preCheck spawn path", async () => {
      const prompt = await preCheckRuns(
        `const p = Bun.spawn(["gh", "pr", "list", "--json", "number"], { stdout: "pipe", stderr: "pipe" });
         const out = await new Response(p.stdout).text();
         const err = await new Response(p.stderr).text();
         console.log(JSON.stringify({ code: await p.exited, out, err, token: process.env.GH_TOKEN, file: process.env.GH_TOKEN_FILE ?? null }));`,
      );
      const seen = JSON.parse(prompt.slice(prompt.indexOf("{"))) as Record<
        string,
        unknown
      >;
      expect(seen.code).toBe(0);
      expect(seen.out).toContain('"number":7');
      expect(seen.token).toBe(BROKER_PLACEHOLDER_TOKEN);
      expect(seen.file).toBeNull();
    });

    it("the runtime's own gh helpers work with no token file and name their org", async () => {
      const user = await ghJson<{ login: string }>(["api", "user"], "globex");
      expect(user.login).toBe("globex-bot");
      const viewer = await ghGraphql<{ data: { viewer: { login: string } } }>(
        "query { viewer { login } }",
        "acme",
      );
      expect(viewer.data.viewer.login).toBe("acme-bot");
      // The runtime's own process env was never given the placeholder.
      expect(process.env.GH_TOKEN).toBeUndefined();
    });

    it("the runtime's own git and gh clone work through the broker with no token file", async () => {
      const proc = Bun.spawn(
        ["git", "ls-remote", "https://github.com/acme/app.git"],
        { env: process.env, stdout: "pipe", stderr: "pipe" },
      );
      const [lsOut, lsErr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect({ code: await proc.exited, lsErr }).toEqual({
        code: 0,
        lsErr: "",
      });
      expect(lsOut).toContain("refs/heads/main");
      const dest = join(root, "cloned");
      await makeCloneRepo()("acme/app", dest);
      expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("hello\n");
      expect(existsSync(join(root, "missing", "gh-token"))).toBe(false);
    });

    it("the placeholder never reaches the API", () => {
      for (const s of apiSeen) {
        expect(s.authorization ?? "").not.toContain(BROKER_PLACEHOLDER_TOKEN);
      }
    });

    it("group off: behavior is unchanged, the config is gone and gh is left as before", async () => {
      expect(existsSync(join(configDir, GH_CONFIG_FILE))).toBe(true);
      await sync(false);
      expect(existsSync(configDir)).toBe(false);
      setEnv("GH_TOKEN", "it-fake-direct-pat");
      const out = await sessionRuns(
        `echo "token=$GH_TOKEN cfg=\${GH_CONFIG_DIR:-none} file=\${GH_TOKEN_FILE:-none}"`,
      );
      expect(out).toContain(
        `token=it-fake-direct-pat cfg=none file=${join(root, "missing", "gh-token")}`,
      );
    });
  },
);
