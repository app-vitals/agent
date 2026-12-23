import { describe, expect, it } from "bun:test";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import { RECORDED_GH_REQUESTS } from "./credential-broker-gh-owner.fixtures.ts";
import {
  GhNodeOwnerResolver,
  ghRequestTargets,
  parseGhPlaceholder,
} from "./credential-broker-gh-owner.ts";
import {
  appTokenGhCredentialSource,
  type GhSocketCredentialRequest,
} from "./credential-broker-gh-socket.ts";

const gql = (
  query: string,
  variables?: Record<string, unknown>,
  operationName?: string,
): GhSocketCredentialRequest => ({
  host: "api.github.com",
  method: "POST",
  path: "/graphql",
  search: "",
  body: JSON.stringify({ query, variables, operationName }),
});

const rest = (path: string, search = "", method = "GET") => ({
  host: "api.github.com",
  method,
  path,
  search,
});

describe("ghRequestTargets: recorded gh requests", () => {
  for (const r of RECORDED_GH_REQUESTS) {
    const label = `${r.command}: ${r.method} ${r.path}${"owner" in r.names ? "" : " (no owner)"}`;
    it(label, () => {
      const t = ghRequestTargets(r);
      if ("owner" in r.names) {
        expect(t.owners).toEqual([r.names.owner]);
        expect(t.introspectionOnly).toBe(false);
      } else if ("ids" in r.names) {
        expect(t.owners).toEqual([]);
        expect(t.nodeIds).toEqual(r.names.ids);
        expect(t.introspectionOnly).toBe(false);
      } else {
        expect(t.owners).toEqual([]);
        expect(t.nodeIds).toEqual([]);
        expect(t.introspectionOnly).toBe(true);
      }
    });
  }
});

describe("ghRequestTargets: REST", () => {
  it("takes the owner from repos/, orgs/ and users/ paths, lowercased", () => {
    expect(ghRequestTargets(rest("/repos/Acme/app/pulls")).owners).toEqual([
      "acme",
    ]);
    expect(ghRequestTargets(rest("/orgs/widgets/repos")).owners).toEqual([
      "widgets",
    ]);
    expect(ghRequestTargets(rest("/users/octo")).owners).toEqual(["octo"]);
  });

  it("names nothing for owner-less paths", () => {
    for (const path of ["/user", "/rate_limit", "/", "/notifications"]) {
      const t = ghRequestTargets(rest(path));
      expect(t).toEqual({
        owners: [],
        nodeIds: [],
        introspectionOnly: false,
        unreadable: false,
      });
    }
  });

  it("reads repo:, org: and user: qualifiers of a search, not negated ones", () => {
    expect(
      ghRequestTargets(
        rest("/search/issues", "?q=%28+foo+%29+type%3Apr+user%3Aacme"),
      ).owners,
    ).toEqual(["acme"]);
    expect(
      ghRequestTargets(
        rest("/search/issues", "?q=bug+repo%3AAcme%2Fapp+org%3Awidgets"),
      ).owners,
    ).toEqual(["acme", "widgets"]);
    expect(
      ghRequestTargets(rest("/search/issues", "?q=bug+-org%3Aacme")).owners,
    ).toEqual([]);
    expect(
      ghRequestTargets(rest("/search/issues", "?q=bug+is%3Aopen")).owners,
    ).toEqual([]);
  });
});

describe("ghRequestTargets: GraphQL", () => {
  it("reads an inline owner argument", () => {
    const t = ghRequestTargets(
      gql('{ repository(owner: "Widgets", name: "lib") { id } }'),
    );
    expect(t.owners).toEqual(["widgets"]);
  });

  it("reads an owner under any variable name, and a variable default", () => {
    expect(
      ghRequestTargets(
        gql(
          "query($who: String!) { repository(owner: $who, name: $n) { id } }",
          { who: "acme", n: "app" },
        ),
      ).owners,
    ).toEqual(["acme"]);
    expect(
      ghRequestTargets(
        gql(
          'query($o: String = "widgets") { repository(owner: $o, name: "x") { id } }',
        ),
      ).owners,
    ).toEqual(["widgets"]);
  });

  it("reads login: of repositoryOwner, organization and user", () => {
    expect(
      ghRequestTargets(
        gql(
          '{ a: repositoryOwner(login: "acme") { id } b: organization(login: "acme") { id } c: user(login: "acme") { id } }',
        ),
      ).owners,
    ).toEqual(["acme"]);
  });

  it("reads owners in fragments, nested fields and the chosen operation only", () => {
    const query = `
      fragment F on Query { repository(owner: "acme", name: "a") { id } }
      query One { ...F }
      query Two { ... on Query { repository(owner: "widgets", name: "b") { id } } }
    `;
    expect(ghRequestTargets(gql(query, {}, "One")).owners).toEqual(["acme"]);
    expect(ghRequestTargets(gql(query, {}, "Two")).owners).toEqual(["widgets"]);
  });

  it("reports every org a request names", () => {
    const t = ghRequestTargets(
      gql(
        '{ a: repository(owner: "acme", name: "x") { id } b: repository(owner: "widgets", name: "y") { id } }',
      ),
    );
    expect(t.owners).toEqual(["acme", "widgets"]);
  });

  it("reads search(query:) qualifiers", () => {
    expect(
      ghRequestTargets(
        gql(
          '{ search(query: "is:pr org:acme", type: ISSUE, first: 5) { issueCount } }',
        ),
      ).owners,
    ).toEqual(["acme"]);
  });

  it("collects node IDs from arguments, input literals and input variables", () => {
    const t = ghRequestTargets(
      gql(
        `mutation($input: UpdatePullRequestInput!, $ids: [ID!]!) {
          a: updatePullRequest(input: $input) { clientMutationId }
          b: addComment(input: { subjectId: "I_1", body: "x", clientMutationId: "c-1" }) { clientMutationId }
          c: node(id: "PR_2") { id }
          d: nodes(ids: $ids) { id }
        }`,
        {
          input: { pullRequestId: "PR_1", labelIds: ["LA_1"], title: "t" },
          ids: ["PR_3"],
        },
      ),
    );
    expect(t.owners).toEqual([]);
    expect(t.nodeIds.sort()).toEqual(["I_1", "LA_1", "PR_1", "PR_2", "PR_3"]);
    expect(t.nodeIds).not.toContain("c-1");
  });

  it("marks a document of only __schema/__type/__typename as introspection", () => {
    expect(
      ghRequestTargets(gql("{ __schema { queryType { name } } }"))
        .introspectionOnly,
    ).toBe(true);
    expect(
      ghRequestTargets(gql('{ __typename T: __type(name: "X") { name } }'))
        .introspectionOnly,
    ).toBe(true);
    expect(
      ghRequestTargets(
        gql('{ T: __type(name: "X") { name } viewer { login } }'),
      ).introspectionOnly,
    ).toBe(false);
  });

  it("names nothing for a body that is not a GraphQL request", () => {
    const empty = {
      owners: [],
      nodeIds: [],
      introspectionOnly: false,
      unreadable: false,
    };
    expect(ghRequestTargets({ ...gql("{"), body: "not json" })).toEqual(empty);
    expect(ghRequestTargets({ ...gql(""), body: undefined })).toEqual(empty);
  });

  it("flags a query string that fails to parse or is over the token cap", () => {
    expect(ghRequestTargets(gql("{ repository(owner: ")).unreadable).toBe(true);
    const big = `{ repository(owner: "other", name: "x") { id ${"a ".repeat(20_000)}} }`;
    expect(ghRequestTargets(gql(big))).toMatchObject({
      owners: [],
      unreadable: true,
    });
  });
});

describe("parseGhPlaceholder", () => {
  it("reads an org override from the placeholder token", () => {
    expect(parseGhPlaceholder("token broker-managed:Acme")).toEqual({
      kind: "override",
      org: "acme",
    });
    expect(parseGhPlaceholder("Bearer broker-managed:widgets")).toEqual({
      kind: "override",
      org: "widgets",
    });
  });

  it("has no override for the plain placeholder, other values or none", () => {
    for (const h of [
      null,
      "",
      "token broker-managed",
      "token ghp_something",
      "Basic Zm9vOmJhcg==",
    ]) {
      expect(parseGhPlaceholder(h)).toEqual({ kind: "none" });
    }
  });

  it("flags an override that is not an org name", () => {
    for (const h of [
      "token broker-managed:",
      "token broker-managed:a/b",
      "token broker-managed:-x",
      `token broker-managed:${"a".repeat(101)}`,
    ]) {
      expect(parseGhPlaceholder(h)).toEqual({ kind: "invalid" });
    }
  });
});

/** A fake GraphQL upstream: each token sees the nodes listed for it. */
function nodeUpstream(visible: Record<string, Record<string, string | null>>) {
  const calls: Array<{ token: string; ids: string[] }> = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const token = (req.headers.get("authorization") ?? "").replace(
      /^token /,
      "",
    );
    const body = JSON.parse(await req.text()) as {
      variables: { ids: string[] };
    };
    calls.push({ token, ids: body.variables.ids });
    const seen = visible[token] ?? {};
    return Response.json({
      data: {
        nodes: body.variables.ids.map((id) => {
          if (!(id in seen)) return null;
          const owner = seen[id];
          return owner === null
            ? { __typename: "User" }
            : {
                __typename: "PullRequest",
                repository: { owner: { login: owner } },
              };
        }),
      },
    });
  }) as typeof fetch;
  return { calls, fetchFn };
}

describe("GhNodeOwnerResolver", () => {
  it("asks each token and uses the owner a node reports", async () => {
    const up = nodeUpstream({
      "a-tok": { PR_a: "Acme" },
      "w-tok": { PR_w: "widgets" },
    });
    const r = new GhNodeOwnerResolver({
      fetch: up.fetchFn,
      graphqlUrl: "https://api.test/graphql",
    });
    const out = await r.resolve(["PR_a", "PR_w", "PR_x"], ["a-tok", "w-tok"]);
    expect(out.get("PR_a")).toBe("acme");
    expect(out.get("PR_w")).toBe("widgets");
    expect(out.has("PR_x")).toBe(false);
  });

  it("records a node with no repository owner (a user) as null", async () => {
    const up = nodeUpstream({ "a-tok": { U_1: null } });
    const r = new GhNodeOwnerResolver({ fetch: up.fetchFn });
    const out = await r.resolve(["U_1"], ["a-tok"]);
    expect(out.get("U_1")).toBeNull();
  });

  it("caches resolved IDs", async () => {
    const up = nodeUpstream({ "a-tok": { PR_a: "acme" } });
    const r = new GhNodeOwnerResolver({ fetch: up.fetchFn });
    await r.resolve(["PR_a"], ["a-tok"]);
    const again = await r.resolve(["PR_a"], ["a-tok"]);
    expect(again.get("PR_a")).toBe("acme");
    expect(up.calls).toHaveLength(1);
  });

  it("treats an upstream error as unresolved, without throwing", async () => {
    const r = new GhNodeOwnerResolver({
      fetch: (async () => {
        throw new Error("down");
      }) as unknown as typeof fetch,
    });
    const out = await r.resolve(["PR_a"], ["a-tok"]);
    expect(out.size).toBe(0);
    const bad = new GhNodeOwnerResolver({
      fetch: (async () =>
        new Response("nope", { status: 502 })) as unknown as typeof fetch,
    });
    expect((await bad.resolve(["PR_a"], ["a-tok"])).size).toBe(0);
  });
});

describe("appTokenGhCredentialSource: several orgs", () => {
  const twoOrgs = () =>
    new AppTokenStore({
      defaultToken: "d-tok",
      ownerTokens: { acme: "a-tok", widgets: "w-tok" },
    });

  const source = (
    visible: Record<string, Record<string, string | null>> = {},
    store = twoOrgs(),
  ) => {
    const up = nodeUpstream(visible);
    return {
      up,
      src: appTokenGhCredentialSource(store, { fetch: up.fetchFn }),
    };
  };

  /** Swaps the recorded org for another one. */
  const asOrg = (text: string, org: string) => text.replaceAll("acme", org);

  for (const org of ["acme", "widgets"]) {
    const want = org === "acme" ? "a-tok" : "w-tok";
    it(`every recorded request for ${org} gets ${org}'s token`, async () => {
      const ids: Record<string, string> = {
        PR_kwDOAbc123: org,
        I_kwDOAbc456: org,
        R_kgDOAbc: org,
      };
      const { src } = source({ [want]: ids });
      for (const r of RECORDED_GH_REQUESTS) {
        const req: GhSocketCredentialRequest = {
          host: "api.github.com",
          method: r.method,
          path: asOrg(r.path, org),
          search: asOrg(r.search, org),
          ...(r.body ? { body: asOrg(r.body, org) } : {}),
        };
        const got = await src.tokenFor(req);
        if ("introspection" in r.names) {
          expect([`a-tok`, `w-tok`, "d-tok"]).toContain(got as string);
        } else {
          expect({ command: r.command, got }).toEqual({
            command: r.command,
            got: want,
          });
        }
      }
    });
  }

  it("resolves an ID-only mutation to the org that owns the node", async () => {
    const { src, up } = source({
      "a-tok": {},
      "w-tok": { PR_w: "widgets" },
    });
    const got = await src.tokenFor(
      gql(
        "mutation($input: AddCommentInput!) { addComment(input: $input) { clientMutationId } }",
        { input: { subjectId: "PR_w", body: "x" } },
      ),
    );
    expect(got).toBe("w-tok");
    expect(up.calls.length).toBeGreaterThan(0);
  });

  it("refuses an unresolvable request with a message showing the override", async () => {
    const { src } = source();
    for (const req of [
      rest("/user"),
      gql("{ viewer { login } }"),
      gql('{ node(id: "PR_unknown") { id } }'),
    ]) {
      const got = await src.tokenFor(req);
      expect(typeof (got as { refused?: unknown }).refused).toBe("string");
      const msg = (got as { refused: string }).refused;
      expect(msg).toContain("GH_TOKEN=broker-managed:<org>");
      expect(msg).toContain("acme");
      expect(msg).toContain("widgets");
      for (const t of ["a-tok", "w-tok", "d-tok"]) {
        expect(msg).not.toContain(t);
      }
    }
  });

  it("never falls back to the default token", async () => {
    const { src } = source();
    expect(await src.tokenFor(rest("/user"))).not.toBe("d-tok");
    expect(await src.tokenFor(rest("/repos/other/app"))).toMatchObject({
      refused: expect.stringContaining("other"),
    });
  });

  it("refuses a request naming two orgs, even with an override", async () => {
    const { src } = source();
    const req = gql(
      '{ a: repository(owner: "acme", name: "x") { id } b: repository(owner: "widgets", name: "y") { id } }',
    );
    for (const override of [undefined, "acme"]) {
      const got = await src.tokenFor({ ...req, override });
      expect(got).toMatchObject({
        refused: expect.stringContaining("more than one"),
      });
    }
  });

  it("refuses an ID-only request whose IDs belong to two orgs", async () => {
    const { src } = source({
      "a-tok": { PR_a: "acme" },
      "w-tok": { PR_w: "widgets" },
    });
    const got = await src.tokenFor(
      gql('{ a: node(id: "PR_a") { id } b: node(id: "PR_w") { id } }'),
    );
    expect(got).toMatchObject({
      refused: expect.stringContaining("more than one"),
    });
  });

  it("uses the override when the request names no org", async () => {
    const { src, up } = source();
    expect(await src.tokenFor({ ...rest("/user"), override: "widgets" })).toBe(
      "w-tok",
    );
    expect(
      await src.tokenFor({
        ...gql('{ node(id: "PR_unknown") { id } }'),
        override: "acme",
      }),
    ).toBe("a-tok");
    expect(up.calls.length).toBeGreaterThan(0);
  });

  it("refuses an override naming an org with no token", async () => {
    const { src } = source();
    const got = await src.tokenFor({ ...rest("/user"), override: "nope" });
    expect(got).toMatchObject({ refused: expect.stringContaining("nope") });
  });

  it("refuses an unparseable or oversized document, even with an override", async () => {
    const { src } = source();
    // Valid GraphQL naming another org, over the parser's token cap.
    const big = `{ repository(owner: "widgets", name: "x") { id ${"a ".repeat(20_000)}} }`;
    for (const req of [gql("{ repository(owner: "), gql(big)]) {
      for (const override of [undefined, "acme"]) {
        const got = await src.tokenFor({ ...req, override });
        expect(typeof (got as { refused?: unknown }).refused).toBe("string");
        const msg = (got as { refused: string }).refused;
        expect(msg).toContain("cannot read this GraphQL document");
        expect(msg).toContain("GH_TOKEN=broker-managed:<org>");
        if (override) expect(msg).toContain(`GH_TOKEN names '${override}'`);
        for (const t of ["a-tok", "w-tok", "d-tok"]) {
          expect(msg).not.toContain(t);
        }
      }
    }
  });

  it("refuses an override that disagrees with the org the request names", async () => {
    const { src } = source();
    const got = await src.tokenFor({
      ...rest("/repos/acme/app"),
      override: "widgets",
    });
    expect(got).toMatchObject({ refused: expect.stringContaining("widgets") });
  });

  it("lets schema introspection use a held token without resolution", async () => {
    const { src, up } = source();
    const got = await src.tokenFor(
      gql('query F { T: __type(name: "PullRequest") { fields { name } } }'),
    );
    expect(["d-tok", "a-tok", "w-tok"]).toContain(got as string);
    expect(up.calls).toEqual([]);
  });
});

describe("appTokenGhCredentialSource: single org and PAT", () => {
  it("a single-org agent gets its token for every request, with no resolution", async () => {
    let fetched = 0;
    const src = appTokenGhCredentialSource(
      new AppTokenStore({ defaultToken: "d-tok", ownerTokens: { acme: "a" } }),
      {
        fetch: (async () => {
          fetched++;
          return Response.json({});
        }) as unknown as typeof fetch,
      },
    );
    for (const req of [
      rest("/user"),
      rest("/repos/acme/app"),
      gql('{ node(id: "PR_x") { id } }'),
      gql("{ viewer { login } }"),
    ]) {
      expect(await src.tokenFor(req)).toBe("a");
    }
    expect(fetched).toBe(0);
  });

  it("a single-org agent refuses an override naming another org", async () => {
    const src = appTokenGhCredentialSource(
      new AppTokenStore({ ownerTokens: { acme: "a" } }),
    );
    expect(await src.tokenFor({ ...rest("/user"), override: "acme" })).toBe(
      "a",
    );
    const got = await src.tokenFor({ ...rest("/user"), override: "widgets" });
    expect((got as { refused: string }).refused).toContain("widgets");
  });

  it("a default-only (PAT or pinned) store gets the default token, override or not", async () => {
    const src = appTokenGhCredentialSource(
      new AppTokenStore({ defaultToken: "pat", ownerTokens: {} }),
      {
        fetch: (async () => {
          throw new Error("must not resolve");
        }) as unknown as typeof fetch,
      },
    );
    expect(await src.tokenFor(gql('{ node(id: "PR_x") { id } }'))).toBe("pat");
    expect(await src.tokenFor({ ...rest("/user"), override: "acme" })).toBe(
      "pat",
    );
  });
});
