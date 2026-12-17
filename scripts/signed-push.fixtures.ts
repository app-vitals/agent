// Shared fakes for the signed-push integration tests: a git helper and a
// stand-in for the REST Git Data API backed by a bare repo.

import { rmSync } from "node:fs";
import { join } from "node:path";

export function git(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
) {
  const p = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
      ...env,
    },
  });
  if (p.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  }
  return p.stdout.toString().trim();
}

export interface FakeOptions {
  /** Commits come back with verification.verified = false. */
  unsigned?: boolean;
  /** Leave this path out of every created tree. */
  dropFileFromTree?: string;
  /** Runs right before the ref is moved (simulates a concurrent push). */
  beforeRefMove?: () => void;
}

export interface Recorded {
  method: string;
  path: string;
  // biome-ignore lint/suspicious/noExplicitAny: loosely typed JSON request body
  body: Record<string, any>;
  auth: string | null;
}

/**
 * Stands in for the REST Git Data API on api.github.com: applies blob, tree,
 * commit and ref requests to a bare repo and records every request.
 */
export function fakeGitHub(bare: string, opts: FakeOptions = {}) {
  const requests: Recorded[] = [];
  const respond = (status: number, data: unknown) =>
    new Response(JSON.stringify(data), { status });
  const hash = (data: Buffer) =>
    Bun.spawnSync(["git", "hash-object", "-w", "--stdin"], {
      cwd: bare,
      stdin: data,
    })
      .stdout.toString()
      .trim();
  let n = 0;

  const fetchFn = (async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const path = new URL(url).pathname;
    // biome-ignore lint/suspicious/noExplicitAny: loosely typed JSON request body
    const body: Record<string, any> = init.body
      ? JSON.parse(String(init.body))
      : {};
    requests.push({
      method,
      path,
      body,
      auth: new Headers(init.headers).get("authorization"),
    });
    const p = path.replace("/repos/acme/widgets", "");

    if (method === "GET" && p === "") {
      return respond(200, { default_branch: "main" });
    }
    if (method === "GET" && p.startsWith("/git/ref/heads/")) {
      try {
        const sha = git(bare, [
          "rev-parse",
          "--verify",
          `refs/heads/${p.slice("/git/ref/heads/".length)}`,
        ]);
        return respond(200, { object: { sha } });
      } catch {
        return respond(404, { message: "Not Found" });
      }
    }
    if (method === "POST" && p === "/git/blobs") {
      return respond(201, {
        sha: hash(Buffer.from(body.content, body.encoding)),
      });
    }
    if (method === "POST" && p === "/git/trees") {
      if (!Array.isArray(body.tree) || body.tree.length === 0) {
        return respond(422, { message: "Invalid tree info" });
      }
      const idx = join(bare, `fake-index-${++n}`);
      const env = { GIT_INDEX_FILE: idx };
      if (body.base_tree) git(bare, ["read-tree", body.base_tree], env);
      for (const e of body.tree) {
        if (e.path === opts.dropFileFromTree) continue;
        if (e.sha === null) {
          Bun.spawnSync(["git", "update-index", "--index-info"], {
            cwd: bare,
            env: { ...process.env, ...env },
            stdin: Buffer.from(`0 ${"0".repeat(40)}\t${e.path}\n`),
          });
          continue;
        }
        const sha = e.sha ?? hash(Buffer.from(e.content));
        git(
          bare,
          [
            "update-index",
            "--add",
            "--cacheinfo",
            `${e.mode},${sha},${e.path}`,
          ],
          env,
        );
      }
      const sha = git(bare, ["write-tree"], env);
      rmSync(idx);
      return respond(201, { sha });
    }
    if (method === "POST" && p === "/git/commits") {
      const args = ["commit-tree", body.tree];
      for (const parent of body.parents) args.push("-p", parent);
      const c = Bun.spawnSync(["git", ...args, "-F", "-"], {
        cwd: bare,
        stdin: Buffer.from(body.message),
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "app[bot]",
          GIT_AUTHOR_EMAIL: "app@users.noreply.github.com",
          GIT_COMMITTER_NAME: "GitHub",
          GIT_COMMITTER_EMAIL: "noreply@github.com",
        },
      })
        .stdout.toString()
        .trim();
      return respond(201, {
        sha: c,
        tree: { sha: body.tree },
        verification: opts.unsigned
          ? { verified: false, reason: "unsigned" }
          : { verified: true, reason: "valid" },
      });
    }
    if (method === "POST" && p === "/git/refs") {
      opts.beforeRefMove?.();
      try {
        git(bare, ["rev-parse", "--verify", body.ref]);
        return respond(422, { message: "Reference already exists" });
      } catch {}
      git(bare, ["update-ref", body.ref, body.sha]);
      return respond(201, { ref: body.ref });
    }
    if (method === "PATCH" && p.startsWith("/git/refs/heads/")) {
      opts.beforeRefMove?.();
      const ref = `refs/heads/${p.slice("/git/refs/heads/".length)}`;
      const cur = git(bare, ["rev-parse", ref]);
      const ff = Bun.spawnSync(
        ["git", "merge-base", "--is-ancestor", cur, body.sha],
        { cwd: bare },
      ).exitCode;
      if (body.force !== true && ff !== 0) {
        return respond(422, { message: "Update is not a fast forward" });
      }
      git(bare, ["update-ref", ref, body.sha]);
      return respond(200, { ref });
    }
    return respond(500, { message: `unexpected ${method} ${path}` });
  }) as unknown as typeof fetch;
  return { fetch: fetchFn, requests };
}
