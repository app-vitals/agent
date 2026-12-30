/**
 * runtime/npm-agent-config.integration.test.ts
 * Real npm, configured only by the child env an `npm` route produces, against
 * two fixture registries through the real broker.
 *
 * Registry URLs use made-up host names, reached through a proxy fixture that
 * stands for the network: whatever npm fetches without the broker shows up
 * there. Set NPM_TEST_CLI to another npm's `bin/npm-cli.js` and
 * NPM_TEST_VERSION to its version to run with it, as CI does for the image's npm.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BROKER_PLACEHOLDER_TOKEN,
  buildChildEnv,
  setChildEnvBrokerRouting,
} from "@app-vitals/agent-lib/child-env";
import { serveCredentialBroker } from "./credential-broker.ts";
import { refreshChildEnvRouting } from "./credential-broker-routes.ts";

const SECRET = "integration-fake-npm-token-91ce";
const SCOPE = "@example-scope";
const TOKEN_VAR = "EXAMPLE_REGISTRY_TOKEN";
const PRIVATE_HOST = "registry.private.example";
const PUBLIC_URL = "http://registry.public.example";
const WIDGETS = `${SCOPE}/widgets`;
const TIMEOUT = 60_000;

const NPM = process.env.NPM_TEST_CLI
  ? ["node", process.env.NPM_TEST_CLI]
  : ["npm"];

interface Seen {
  /** `private` or `public` behind the broker, `direct` through the proxy. */
  via: "private" | "public" | "direct";
  host: string;
  path: string;
  authorization: string | undefined;
}

interface Pkg {
  name: string;
  data: Buffer;
  integrity: string;
  tarball: string;
}

async function exec(
  cmd: string[],
  cwd: string,
  env: Record<string, string | undefined>,
) {
  const proc = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, output: `${stdout}\n${stderr}` };
}

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
) {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

describe("npm configured from an npm route (integration)", () => {
  let dir: string;
  let seen: Seen[];
  let packages: Pkg[];
  let privateHost: string;
  let servers: Array<{ close: () => void }>;
  let broker: ReturnType<typeof serveCredentialBroker>;
  let proxyPort: number;

  const pkg = async (name: string, base: string): Promise<Pkg> => {
    const root = join(dir, "packages", name.replace("/", "_"));
    mkdirSync(join(root, "package"), { recursive: true });
    writeFileSync(
      join(root, "package/package.json"),
      JSON.stringify({ name, version: "1.0.0" }),
    );
    await exec(["tar", "-czf", "p.tgz", "package"], root, process.env);
    const data = readFileSync(join(root, "p.tgz"));
    const file = `${name.split("/").pop()}-1.0.0.tgz`;
    return {
      name,
      data,
      integrity: `sha512-${new Bun.CryptoHasher("sha512").update(data).digest("base64")}`,
      tarball: `${base}/${name}/-/${file}`,
    };
  };

  /** Serves packuments and tarballs; a private one only with the token. */
  const serve = (
    via: Seen["via"],
    isPrivate: boolean,
    req: IncomingMessage,
    res: ServerResponse,
  ) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const { authorization } = req.headers;
    seen.push({ via, host: url.host, path: url.pathname, authorization });
    if (isPrivate && authorization !== `Bearer ${SECRET}`) {
      res.writeHead(401).end("{}");
      return;
    }
    const path = decodeURIComponent(url.pathname).replace(/^\/repo\//, "/");
    const found = packages.find(
      (p) => path === `/${p.name}` || path.startsWith(`/${p.name}/-/`),
    );
    if (!found) {
      res.writeHead(404).end("{}");
      return;
    }
    if (path !== `/${found.name}`) {
      res.writeHead(200).end(found.data);
      return;
    }
    const { name, integrity, tarball } = found;
    const version = {
      name,
      version: "1.0.0",
      dist: { tarball, integrity },
    };
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        name,
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": version },
      }),
    );
  };

  /** Starts the fixtures, the broker and the child env routing. */
  async function start(options: { host?: string; source?: string } = {}) {
    privateHost = options.host ?? PRIVATE_HOST;
    packages = [
      await pkg(WIDGETS, `http://${privateHost}/repo`),
      await pkg("gadgets", PUBLIC_URL),
    ];
    const priv = await listen((q, r) => serve("private", true, q, r));
    const pub = await listen((q, r) => serve("public", false, q, r));
    const proxy = await listen((q, r) =>
      serve("direct", (q.url ?? "").includes(PRIVATE_HOST), q, r),
    );
    proxyPort = proxy.port;
    servers = [priv, pub, proxy];
    broker = serveCredentialBroker({
      routes: () => [
        {
          name: "npm",
          kind: "npm",
          upstream: `http://127.0.0.1:${priv.port}/repo/`,
          policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
          credential: SECRET,
          npm: {
            scopes: [SCOPE],
            publicUpstream: `http://127.0.0.1:${pub.port}`,
          },
        },
      ],
      port: 0,
      write: () => {},
    });
    await refreshChildEnvRouting({
      apiUrl: "http://admin.test",
      agentId: "a1",
      apiKey: "unused",
      fetch: (async () =>
        Response.json({
          routes: [
            {
              name: "npm",
              kind: "npm",
              enabled: true,
              upstream: `http://${privateHost}/repo/`,
              credentialSource: options.source ?? `secret:${TOKEN_VAR}`,
              scopes: [SCOPE],
            },
          ],
        })) as unknown as typeof fetch,
      port: broker.port,
      apply: setChildEnvBrokerRouting,
    });
  }

  /** The env the runtime would spawn a process with, isolated from the host. */
  const childEnv = (extra: Record<string, string> = {}) =>
    buildChildEnv({
      PATH: process.env.PATH,
      HOME: join(dir, "home"),
      SHIPWRIGHT_AGENT_TOOLS_API_KEY: "made-up-tools-key",
      npm_config_cache: join(dir, "cache"),
      npm_config_globalconfig: join(dir, "globalrc"),
      npm_config_proxy: `http://127.0.0.1:${proxyPort}`,
      npm_config_noproxy: "127.0.0.1",
      npm_config_fetch_retries: "0",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
      ...extra,
    });

  const npm = (args: string[], env = childEnv()) =>
    exec([...NPM, ...args], join(dir, "app"), env);

  const appFile = (name: string) => join(dir, "app", name);
  const lockfile = () => readFileSync(appFile("package-lock.json"), "utf8");
  const installed = (name: string) =>
    existsSync(appFile(`node_modules/${name}/package.json`));

  function writeApp(files: Record<string, unknown>) {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(appFile(name)), { recursive: true });
      writeFileSync(
        appFile(name),
        typeof content === "string"
          ? content
          : `${JSON.stringify(content, null, 2)}\n`,
      );
    }
  }

  /** A repo .npmrc naming the private registry and a token variable. */
  const projectNpmrc = () =>
    `${SCOPE}:registry=http://${privateHost}/repo/\n//${privateHost}/repo/:_authToken=\${${TOKEN_VAR}}\n`;

  const APP = { name: "app", version: "1.0.0" };

  /** package.json and a lockfile naming both packages' registry URLs. */
  function writeLockedApp(scripts: Record<string, string> = {}) {
    const dependencies = Object.fromEntries(
      packages.map((p) => [p.name, "1.0.0"]),
    );
    writeApp({
      ".npmrc": projectNpmrc(),
      "package.json": { ...APP, scripts, dependencies },
      "package-lock.json": {
        ...APP,
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": { ...APP, dependencies },
          ...Object.fromEntries(
            packages.map((p) => [
              `node_modules/${p.name}`,
              {
                version: "1.0.0",
                resolved: p.tarball,
                integrity: p.integrity,
              },
            ]),
          ),
        },
      },
    });
  }

  /** The private registry got the token and only it did. */
  function expectTokenOnlyAtPrivate() {
    for (const s of seen) {
      if (s.via === "private") expect(s.authorization).toBe(`Bearer ${SECRET}`);
      else expect(s.authorization ?? "").not.toContain(SECRET);
      if (s.via === "public") expect(s.authorization).toBeUndefined();
    }
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "npm-agent-config-"));
    mkdirSync(join(dir, "home"));
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "globalrc"), "");
    seen = [];
  });

  afterEach(async () => {
    setChildEnvBrokerRouting(null);
    await broker.stop();
    for (const s of servers) s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.if(process.env.NPM_TEST_CLI !== undefined)(
    "runs the npm version NPM_TEST_VERSION names",
    async () => {
      await start();
      const { stdout } = Bun.spawnSync([...NPM, "--version"], {
        cwd: join(dir, "app"),
        env: childEnv(),
      });
      expect(stdout.toString().trim()).toBe(process.env.NPM_TEST_VERSION ?? "");
    },
    TIMEOUT,
  );

  it.each([
    ["on the default port", PRIVATE_HOST],
    ["on an explicit port", `${PRIVATE_HOST}:8443`],
  ])(
    "runs npm ci with a private registry %s, leaving the lockfile as it was",
    async (_, host) => {
      await start({ host });
      writeLockedApp();
      const before = lockfile();
      const env = childEnv();
      expect(env[TOKEN_VAR]).toBe(BROKER_PLACEHOLDER_TOKEN);
      expect(JSON.stringify(env)).not.toContain(SECRET);

      const result = await npm(["ci"], env);

      expect(result.output).not.toContain("npm error");
      expect(result.code).toBe(0);
      for (const p of packages) expect(installed(p.name)).toBe(true);
      expect(lockfile()).toBe(before);
      expectTokenOnlyAtPrivate();
      expect(seen.filter((s) => s.via === "private")).toHaveLength(1);
      // The public tarball is on another host, so it is fetched directly.
      expect(seen.filter((s) => s.via !== "private")).toMatchObject([
        { via: "direct", host: new URL(PUBLIC_URL).host },
      ]);
    },
    TIMEOUT,
  );

  it(
    "writes no broker or loopback address into the lockfile on npm install",
    async () => {
      await start();
      writeApp({ ".npmrc": projectNpmrc(), "package.json": APP });

      const result = await npm(["install", WIDGETS, "gadgets"]);

      expect(result.code).toBe(0);
      const lock = lockfile();
      for (const p of packages) expect(lock).toContain(p.tarball);
      for (const address of ["127.0.0.1", "localhost", `${broker.port}/npm`]) {
        expect(lock).not.toContain(address);
      }
      expectTokenOnlyAtPrivate();
      // Metadata of both, and the private tarball, went through the broker.
      expect(seen.filter((s) => s.via === "private")).toHaveLength(2);
      expect(seen.some((s) => s.via === "public")).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "does not fail on a .npmrc token variable a literal route leaves unset",
    async () => {
      await start({ source: "literal" });
      writeLockedApp();
      expect(childEnv()[TOKEN_VAR]).toBeUndefined();

      expect((await npm(["ci"])).code).toBe(0);
      expect((await npm(["install"])).code).toBe(0);
      expectTokenOnlyAtPrivate();
    },
    TIMEOUT,
  );

  it(
    "keeps a file: tarball dependency installable",
    async () => {
      await start();
      writeFileSync(appFile("local.tgz"), packages[1]?.data as Buffer);
      writeApp({ "package.json": APP });
      const env = childEnv({ npm_config_allow_file: "all" });

      expect((await npm(["install", "file:./local.tgz"], env)).code).toBe(0);
      rmSync(appFile("node_modules"), { recursive: true });
      expect((await npm(["ci"], env)).code).toBe(0);
    },
    TIMEOUT,
  );

  // npm never exports `@scope:` keys to scripts, and dash drops the inherited
  // ones: their names are not shell identifiers. bash keeps them.
  it(
    "from a package script run by sh, installs a lockfile and new packages of a scope no .npmrc names",
    async () => {
      await start();
      // The running npm, not whichever one PATH has.
      const self = '"$npm_node_execpath" "$npm_execpath"';
      const scripts = {
        ci: `${self} ci`,
        restore: `${self} install`,
        add: `${self} install ${WIDGETS} --prefer-online`,
      };
      writeLockedApp(scripts);
      const before = lockfile();

      expect((await npm(["run", "ci"])).code).toBe(0);
      expect(lockfile()).toBe(before);
      rmSync(appFile("node_modules"), { recursive: true });
      expect((await npm(["run", "restore"])).code).toBe(0);
      expect(lockfile()).toBe(before);
      expectTokenOnlyAtPrivate();

      // The documented limit: the repo's scope line wins once sh has dropped
      // the variable, and npm goes to the private registry with no real token.
      const shKeeps = (
        await exec(["sh", "-c", "env"], dir, childEnv())
      ).output.includes(`npm_config_${SCOPE}:registry=`);
      seen = [];
      const named = await npm(["run", "add"]);
      expect(named.code === 0).toBe(shKeeps);
      expect(seen.some((s) => s.via === "direct" && s.path.includes("repo"))) //
        .toBe(!shKeeps);

      // With no scope line the default registry, the broker, serves it.
      rmSync(appFile(".npmrc"));
      rmSync(appFile("node_modules"), { recursive: true, force: true });
      seen = [];
      expect((await npm(["run", "add"])).code).toBe(0);
      expect(seen.some((s) => s.via === "private")).toBe(true);
      expectTokenOnlyAtPrivate();
    },
    TIMEOUT,
  );
});
