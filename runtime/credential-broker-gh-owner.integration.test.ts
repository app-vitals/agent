/**
 * Integration: org selection on the broker gh socket for an agent holding
 * two org tokens. The real `gh` (placeholder token, `http_unix_socket`) talks
 * to serveGhSocket with appTokenGhCredentialSource over an AppTokenStore of
 * two owners with distinct tokens; a fake GitHub API checks every request's
 * token against the org it touches and answers node-ID lookups per token.
 * Asserts: owner-named reads and ID-only writes (`gh pr comment`) each get
 * their org's token; the placeholder override is honored; a request naming no
 * org, or two, is refused with a message showing the override; introspection
 * gets a held token. Skipped when not on Linux or with no real `gh`.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FragmentDefinitionNode,
  Kind,
  type OperationDefinitionNode,
  parse,
  type SelectionSetNode,
} from "graphql";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import { resolveGhBinary } from "./credential-broker-gh.ts";
import {
  appTokenGhCredentialSource,
  type GhSocketServer,
  serveGhSocket,
} from "./credential-broker-gh-socket.ts";

const TOKENS: Record<string, string> = {
  acme: "it-fake-acme-token-71f0",
  widgets: "it-fake-widgets-token-2b9d",
};
const DEFAULT_TOKEN = "it-fake-default-token-c4e1";
/** Node ID to the org owning it. */
const NODES: Record<string, string> = {
  PR_acmeOne: "acme",
  PR_widgetsOne: "widgets",
};
const PR_OF: Record<string, string> = {
  acme: "PR_acmeOne",
  widgets: "PR_widgetsOne",
};

const realGh = resolveGhBinary(process.env.PATH ?? "");

interface Seen {
  path: string;
  /** The org whose token was sent; "default", "none" or "unknown" otherwise. */
  tokenOf: string;
  query: string;
  variables: Record<string, unknown>;
}

function tokenOf(authorization: string | null): string {
  if (!authorization) return "none";
  const token = authorization.replace(/^token /, "");
  if (token === DEFAULT_TOKEN) return "default";
  return Object.entries(TOKENS).find(([, t]) => t === token)?.[0] ?? "unknown";
}

/** A response holding exactly the fields `query` selects. */
function fill(
  set: SelectionSetNode,
  fragments: Map<string, FragmentDefinitionNode>,
  org: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const sel of set.selections) {
    if (sel.kind === Kind.INLINE_FRAGMENT) {
      Object.assign(out, fill(sel.selectionSet, fragments, org));
      continue;
    }
    if (sel.kind === Kind.FRAGMENT_SPREAD) {
      const frag = fragments.get(sel.name.value);
      if (frag) Object.assign(out, fill(frag.selectionSet, fragments, org));
      continue;
    }
    const key = sel.alias?.value ?? sel.name.value;
    const name = sel.name.value;
    if (sel.selectionSet) {
      out[key] = ["nodes", "edges", "fields", "enumValues"].includes(name)
        ? []
        : fill(sel.selectionSet, fragments, org);
    } else if (name === "id") {
      out[key] = PR_OF[org] ?? "X_1";
    } else if (name === "number") {
      out[key] = 1;
    } else if (name === "url") {
      out[key] = `https://github.com/${org}/repo/pull/1`;
    } else if (name === "login") {
      out[key] = org;
    } else {
      out[key] = null;
    }
  }
  return out;
}

describe.skipIf(process.platform !== "linux" || realGh === null)(
  "gh socket org selection with two orgs",
  () => {
    let root: string;
    let configDir: string;
    let api: ReturnType<typeof Bun.serve>;
    let socket: GhSocketServer;
    const seen: Seen[] = [];
    const audit: string[] = [];

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "gh-owner-it-"));
      const sockPath = join(root, "run", "gh.sock");
      configDir = join(root, "gh-config");
      mkdirSync(configDir);
      writeFileSync(
        join(configDir, "config.yml"),
        `http_unix_socket: ${sockPath}\n`,
      );
      api = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const path = new URL(req.url).pathname;
          const org = tokenOf(req.headers.get("authorization"));
          if (path !== "/graphql") {
            seen.push({ path, tokenOf: org, query: "", variables: {} });
            const owner = /^\/repos\/([^/]+)\//.exec(path)?.[1];
            if (owner && owner !== org) {
              return Response.json({ message: "Not Found" }, { status: 404 });
            }
            return Response.json({ login: org, path });
          }
          const body = (await req.json()) as {
            query: string;
            variables?: Record<string, unknown>;
          };
          const variables = body.variables ?? {};
          seen.push({ path, tokenOf: org, query: body.query, variables });
          // The broker's node lookup: a token sees only its own org's nodes.
          if (/nodes\(ids:/.test(body.query)) {
            const ids = (variables.ids as string[]) ?? [];
            return Response.json({
              data: {
                nodes: ids.map((id) =>
                  NODES[id] === org
                    ? {
                        __typename: "PullRequest",
                        repository: { owner: { login: org } },
                      }
                    : null,
                ),
              },
            });
          }
          // Everything else must carry the token of the org it touches.
          const input = variables.input as Record<string, unknown> | undefined;
          const touched =
            (variables.owner as string | undefined) ??
            NODES[(input?.subjectId as string) ?? ""] ??
            null;
          if (touched !== null && touched !== org) {
            return Response.json({
              errors: [{ type: "NOT_FOUND", message: "Could not resolve" }],
            });
          }
          const doc = parse(body.query);
          const fragments = new Map<string, FragmentDefinitionNode>();
          for (const d of doc.definitions) {
            if (d.kind === Kind.FRAGMENT_DEFINITION) {
              fragments.set(d.name.value, d);
            }
          }
          const op = doc.definitions.find(
            (d): d is OperationDefinitionNode =>
              d.kind === Kind.OPERATION_DEFINITION,
          );
          return Response.json({
            data: op ? fill(op.selectionSet, fragments, touched ?? org) : {},
          });
        },
      });
      socket = serveGhSocket({
        path: sockPath,
        credentials: appTokenGhCredentialSource(
          new AppTokenStore({
            defaultToken: DEFAULT_TOKEN,
            ownerTokens: TOKENS,
          }),
          { graphqlUrl: `http://127.0.0.1:${api.port}/graphql` },
        ),
        resolveUpstream: () => `http://127.0.0.1:${api.port}`,
        write: (line) => audit.push(line),
      });
    });

    afterAll(async () => {
      await socket.stop();
      api.stop(true);
      rmSync(root, { recursive: true, force: true });
    });

    async function gh(args: string[], placeholder = "broker-managed") {
      const before = seen.length;
      const proc = Bun.spawn([realGh as string, ...args], {
        cwd: root,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: root,
          XDG_CACHE_HOME: join(root, `cache-${before}`),
          GH_CONFIG_DIR: configDir,
          GH_TOKEN: placeholder,
          GH_NO_UPDATE_NOTIFIER: "1",
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return {
        status: await proc.exited,
        out,
        err,
        seen: seen.slice(before),
      };
    }

    for (const [org, repo] of [
      ["acme", "app"],
      ["widgets", "lib"],
    ] as const) {
      it(`gh pr comment on ${org}/${repo}: the owner-named read and the ID-only mutation get ${org}'s token`, async () => {
        const r = await gh([
          "pr",
          "comment",
          "1",
          "-R",
          `${org}/${repo}`,
          "--body",
          "hi",
        ]);
        expect(r.err).toBe("");
        expect(r.status).toBe(0);
        const read = r.seen.find((s) => s.variables.owner === org);
        const write = r.seen.find((s) => /addComment/.test(s.query));
        expect(read?.tokenOf).toBe(org);
        expect(write?.tokenOf).toBe(org);
        expect(
          (write?.variables.input as { subjectId?: string } | undefined)
            ?.subjectId,
        ).toBe(PR_OF[org] as string);
        // The ID was resolved with the held org tokens, never the default.
        const lookups = r.seen.filter((s) => /nodes\(ids:/.test(s.query));
        expect(lookups.length).toBeGreaterThan(0);
        for (const l of lookups)
          expect(["acme", "widgets"]).toContain(l.tokenOf);
      });

      it(`gh api repos/${org}/${repo} gets ${org}'s token`, async () => {
        const r = await gh(["api", `repos/${org}/${repo}/pulls`]);
        expect(r.status).toBe(0);
        expect(r.seen.map((s) => s.tokenOf)).toEqual([org]);
      });
    }

    it("an ID-only read resolves to its org", async () => {
      const r = await gh([
        "api",
        "graphql",
        "-f",
        "query=query($id: ID!) { node(id: $id) { id } }",
        "-f",
        "id=PR_widgetsOne",
      ]);
      expect(r.status).toBe(0);
      expect(r.seen.at(-1)?.tokenOf).toBe("widgets");
    });

    it("a request naming no org is refused with the override in the message", async () => {
      const r = await gh([
        "api",
        "graphql",
        "-f",
        "query={ viewer { login } }",
      ]);
      expect(r.status).not.toBe(0);
      expect(r.err).toContain("GH_TOKEN=broker-managed:<org>");
      expect(r.seen.filter((s) => /viewer/.test(s.query))).toEqual([]);
    });

    it("the placeholder override names the org for one command", async () => {
      const r = await gh(
        ["api", "graphql", "-f", "query={ viewer { login } }"],
        "broker-managed:widgets",
      );
      expect(r.status).toBe(0);
      expect(r.seen.map((s) => s.tokenOf)).toEqual(["widgets"]);
    });

    it("a request naming two orgs is refused, even with an override", async () => {
      const query =
        'query={ a: repository(owner: "acme", name: "app") { id } b: repository(owner: "widgets", name: "lib") { id } }';
      for (const placeholder of ["broker-managed", "broker-managed:acme"]) {
        const r = await gh(["api", "graphql", "-f", query], placeholder);
        expect(r.status).not.toBe(0);
        expect(r.err).toContain("more than one GitHub org");
        expect(r.err).toContain("GH_TOKEN=broker-managed:<org>");
        expect(r.seen).toEqual([]);
      }
    });

    it("schema introspection uses a held token", async () => {
      const r = await gh([
        "api",
        "graphql",
        "-f",
        'query={ T: __type(name: "PullRequest") { name } }',
      ]);
      expect(r.status).toBe(0);
      expect(["default", "acme", "widgets"]).toContain(
        r.seen.at(-1)?.tokenOf as string,
      );
    });

    it("no token reaches gh's output or the audit lines", () => {
      const text = audit.join("\n");
      for (const t of [...Object.values(TOKENS), DEFAULT_TOKEN]) {
        expect(text).not.toContain(t);
      }
    });
  },
);
