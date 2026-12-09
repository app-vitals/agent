/**
 * runtime/credential-broker-gh-owner.ts
 *
 * Which org's token a request on the gh socket (credential-broker-gh-socket.ts)
 * gets, for an agent holding tokens for several orgs
 * (docs/credential-broker-gh-spike.md, "Several orgs"):
 *
 * 1. The orgs the request names: the owner in a REST path (`/repos/<o>/...`,
 *    `/orgs/<o>`, `/users/<o>`) or in `repo:`/`org:`/`user:` search
 *    qualifiers; in a GraphQL document, `owner:` arguments, `login:` of
 *    `repositoryOwner`/`organization`/`user`, and search `query:` qualifiers,
 *    literal or through a variable of any name. The document is parsed with
 *    a real GraphQL parser.
 * 2. A request that names no org but carries node IDs (`gh` writes name their
 *    target by ID only) is resolved with a `nodes(ids:)` query under each held
 *    token: the org is the owner the node reports. Results are cached.
 * 3. A document of only `__schema`/`__type`/`__typename` (gh's feature
 *    detection) may use any held token.
 * 4. Otherwise the placeholder override, `GH_TOKEN=broker-managed:<org>`.
 * 5. Otherwise refuse. A request naming (or resolving to) two orgs is always
 *    refused, as is a GraphQL `query` that fails to parse or exceeds the
 *    token cap (what it names is unknown); an override disagreeing with the named org is refused. There is
 *    never a default-org fallback.
 *
 * Agents holding at most one org token (single org, or a default-only store
 * such as a PAT) skip all of this: see appTokenGhCredentialSource.
 */

import {
  type DocumentNode,
  type FragmentDefinitionNode,
  Kind,
  type OperationDefinitionNode,
  parse,
  type SelectionSetNode,
  type ValueNode,
} from "graphql";

/** The placeholder token the runtime gives the model's `gh`. */
export const GH_SOCKET_PLACEHOLDER: string = "broker-managed";

/** What a request names, for org selection. */
export interface GhRequestTargets {
  /** Lowercase orgs the request names, distinct and sorted. */
  owners: string[];
  /** Node IDs in the request's arguments, distinct, in order of appearance. */
  nodeIds: string[];
  /** A GraphQL document of schema introspection only. */
  introspectionOnly: boolean;
  /**
   * A GraphQL body whose `query` string could not be read: it fails to parse
   * or exceeds the token cap. What it names is unknown, so it is refused.
   */
  unreadable: boolean;
}

/** The parts of a socket request org selection reads. */
export interface GhTargetRequest {
  method: string;
  path: string;
  search: string;
  /** The body of a GraphQL request (POST /graphql). */
  body?: string;
}

/** Caps on what is read from one request. */
const MAX_GRAPHQL_TOKENS = 20_000;
const MAX_NODE_IDS = 50;
const MAX_ID_LENGTH = 200;

const API_OWNER_PATH = /^\/(?:repos|orgs|users)\/([^/]+)(?:\/|$)/;
/** `repo:o/r`, `org:o`, `user:o` (optionally quoted), not negated. */
const SEARCH_QUALIFIER =
  /(^|[\s(])(repo|org|user):"?([A-Za-z0-9][A-Za-z0-9._-]*)/gi;
const OWNER_ARG_FIELDS = new Set(["repositoryOwner", "organization", "user"]);
const INTROSPECTION_FIELDS = new Set(["__schema", "__type", "__typename"]);

function emptyTargets(): GhRequestTargets {
  return {
    owners: [],
    nodeIds: [],
    introspectionOnly: false,
    unreadable: false,
  };
}

function searchOwners(query: string, into: Set<string>): void {
  for (const m of query.matchAll(SEARCH_QUALIFIER)) {
    const value = m[3] as string;
    const owner = m[2]?.toLowerCase() === "repo" ? value.split("/")[0] : value;
    if (owner) into.add(owner.toLowerCase());
  }
}

function isIdKey(key: string): boolean {
  return (
    key === "id" ||
    key === "ids" ||
    ((key.endsWith("Id") || key.endsWith("Ids")) && key !== "clientMutationId")
  );
}

function addIds(value: unknown, into: Set<string>): void {
  const list = Array.isArray(value) ? value : [value];
  for (const v of list) {
    if (
      typeof v === "string" &&
      v.length > 0 &&
      v.length <= MAX_ID_LENGTH &&
      into.size < MAX_NODE_IDS
    ) {
      into.add(v);
    }
  }
}

/** Node IDs under ID-named keys of a JSON variable value. */
function idsInJson(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > 8 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const v of value) idsInJson(v, into, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (isIdKey(k)) addIds(v, into);
    else idsInJson(v, into, depth + 1);
  }
}

interface GraphqlScope {
  variables: Record<string, unknown>;
  defaults: Map<string, ValueNode>;
  fragments: Map<string, FragmentDefinitionNode>;
  owners: Set<string>;
  ids: Set<string>;
}

/** The JSON value of an argument, following variables (and their defaults). */
function argumentValue(
  node: ValueNode,
  scope: GraphqlScope,
  depth = 0,
): unknown {
  if (depth > 8) return undefined;
  switch (node.kind) {
    case Kind.VARIABLE: {
      const name = node.name.value;
      if (Object.hasOwn(scope.variables, name)) return scope.variables[name];
      const def = scope.defaults.get(name);
      return def ? argumentValue(def, scope, depth + 1) : undefined;
    }
    case Kind.STRING:
    case Kind.ENUM:
      return node.value;
    case Kind.LIST:
      return node.values.map((v) => argumentValue(v, scope, depth + 1));
    case Kind.OBJECT:
      return Object.fromEntries(
        node.fields.map((f) => [
          f.name.value,
          argumentValue(f.value, scope, depth + 1),
        ]),
      );
    default:
      return undefined;
  }
}

function walkSelections(
  set: SelectionSetNode,
  scope: GraphqlScope,
  seenFragments: Set<string>,
): void {
  for (const sel of set.selections) {
    if (sel.kind === Kind.FRAGMENT_SPREAD) {
      const name = sel.name.value;
      const frag = scope.fragments.get(name);
      if (frag && !seenFragments.has(name)) {
        seenFragments.add(name);
        walkSelections(frag.selectionSet, scope, seenFragments);
      }
      continue;
    }
    if (sel.kind === Kind.INLINE_FRAGMENT) {
      walkSelections(sel.selectionSet, scope, seenFragments);
      continue;
    }
    const field = sel.name.value;
    for (const arg of sel.arguments ?? []) {
      const name = arg.name.value;
      const value = argumentValue(arg.value, scope);
      if (
        name === "owner" ||
        (name === "login" && OWNER_ARG_FIELDS.has(field))
      ) {
        if (typeof value === "string" && value) {
          scope.owners.add(value.toLowerCase());
        }
      } else if (name === "query" && field === "search") {
        if (typeof value === "string") searchOwners(value, scope.owners);
      } else if (isIdKey(name)) {
        addIds(value, scope.ids);
      } else {
        idsInJson(value, scope.ids);
      }
    }
    if (sel.selectionSet)
      walkSelections(sel.selectionSet, scope, seenFragments);
  }
}

/** Root field names of an operation, through fragments. */
function rootFields(
  set: SelectionSetNode,
  fragments: Map<string, FragmentDefinitionNode>,
  seen: Set<string>,
  into: Set<string>,
): void {
  for (const sel of set.selections) {
    if (sel.kind === Kind.FIELD) into.add(sel.name.value);
    else if (sel.kind === Kind.INLINE_FRAGMENT) {
      rootFields(sel.selectionSet, fragments, seen, into);
    } else {
      const frag = fragments.get(sel.name.value);
      if (frag && !seen.has(sel.name.value)) {
        seen.add(sel.name.value);
        rootFields(frag.selectionSet, fragments, seen, into);
      }
    }
  }
}

function graphqlTargets(body: string): GhRequestTargets {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return emptyTargets();
  }
  if (typeof payload !== "object" || payload === null) return emptyTargets();
  const p = payload as Record<string, unknown>;
  if (typeof p.query !== "string") return emptyTargets();
  let doc: DocumentNode;
  try {
    doc = parse(p.query, { maxTokens: MAX_GRAPHQL_TOKENS, noLocation: true });
  } catch {
    // GitHub may still run a document this parser rejects (one over the
    // token cap, say), so its orgs are unknown, not absent.
    return { ...emptyTargets(), unreadable: true };
  }
  const fragments = new Map<string, FragmentDefinitionNode>();
  const operations: OperationDefinitionNode[] = [];
  for (const def of doc.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def);
    } else if (def.kind === Kind.OPERATION_DEFINITION) {
      operations.push(def);
    }
  }
  // The named operation; without a name, every operation (GitHub runs one,
  // so reading them all only adds names).
  const name = typeof p.operationName === "string" ? p.operationName : null;
  const chosen = name
    ? operations.filter((o) => o.name?.value === name)
    : operations;
  if (chosen.length === 0) return emptyTargets();

  const variables =
    typeof p.variables === "object" &&
    p.variables !== null &&
    !Array.isArray(p.variables)
      ? (p.variables as Record<string, unknown>)
      : {};
  const owners = new Set<string>();
  const ids = new Set<string>();
  const roots = new Set<string>();
  for (const op of chosen) {
    const defaults = new Map<string, ValueNode>();
    for (const v of op.variableDefinitions ?? []) {
      if (v.defaultValue) defaults.set(v.variable.name.value, v.defaultValue);
    }
    walkSelections(
      op.selectionSet,
      { variables, defaults, fragments, owners, ids },
      new Set(),
    );
    rootFields(op.selectionSet, fragments, new Set(), roots);
  }
  return {
    owners: [...owners].sort(),
    nodeIds: [...ids],
    introspectionOnly:
      roots.size > 0 && [...roots].every((f) => INTROSPECTION_FIELDS.has(f)),
    unreadable: false,
  };
}

/** What `request` names: orgs, node IDs, or schema introspection only. */
export function ghRequestTargets(request: GhTargetRequest): GhRequestTargets {
  if (request.path === "/graphql") {
    return request.method.toUpperCase() === "POST" && request.body
      ? graphqlTargets(request.body)
      : emptyTargets();
  }
  const owners = new Set<string>();
  const owner = API_OWNER_PATH.exec(request.path)?.[1];
  if (owner) owners.add(owner.toLowerCase());
  if (request.path.startsWith("/search/")) {
    const q = new URLSearchParams(request.search).get("q");
    if (q) searchOwners(q, owners);
  }
  return {
    owners: [...owners].sort(),
    nodeIds: [],
    introspectionOnly: false,
    unreadable: false,
  };
}

// ─── Placeholder override ────────────────────────────────────────────────────

export type GhPlaceholder =
  | { kind: "none" }
  | { kind: "override"; org: string }
  | { kind: "invalid" };

const OVERRIDE_PREFIX = `${GH_SOCKET_PLACEHOLDER}:`;
const ORG_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;

/**
 * The org override in the client's Authorization header: gh sends its
 * GH_TOKEN, so `GH_TOKEN=broker-managed:<org>` arrives as
 * `token broker-managed:<org>`. Any other value carries no override.
 */
export function parseGhPlaceholder(
  authorization: string | null,
): GhPlaceholder {
  const m = /^(?:token|bearer)\s+(\S+)\s*$/i.exec(authorization ?? "");
  const value = m?.[1];
  if (!value?.startsWith(OVERRIDE_PREFIX)) return { kind: "none" };
  const org = value.slice(OVERRIDE_PREFIX.length);
  return ORG_NAME.test(org)
    ? { kind: "override", org: org.toLowerCase() }
    : { kind: "invalid" };
}

/** How to name an org for one command; shown in every refusal. */
export const GH_OVERRIDE_HINT: string = `GH_TOKEN=${OVERRIDE_PREFIX}<org> gh ...`;

// ─── Node ID resolution ──────────────────────────────────────────────────────

const OWNER_OF_NODE = `query($ids: [ID!]!) { nodes(ids: $ids) { __typename
  ... on Repository { owner { login } }
  ... on RepositoryNode { repository { owner { login } } }
  ... on Label { repository { owner { login } } }
  ... on Milestone { repository { owner { login } } }
  ... on Ref { repository { owner { login } } }
  ... on Commit { repository { owner { login } } }
  ... on PullRequestReviewThread { repository { owner { login } } }
  ... on Organization { login }
} }`;

export interface GhNodeOwnerResolverOptions {
  fetch?: typeof fetch;
  /** The GraphQL endpoint; defaults to https://api.github.com/graphql. */
  graphqlUrl?: string;
  timeoutMs?: number;
  /** Most IDs remembered. */
  cacheSize?: number;
}

interface NodeShape {
  __typename?: unknown;
  login?: unknown;
  owner?: { login?: unknown } | null;
  repository?: { owner?: { login?: unknown } | null } | null;
}

function ownerOfNode(node: NodeShape): string | null {
  const login =
    node.owner?.login ??
    node.repository?.owner?.login ??
    (node.__typename === "Organization" ? node.login : undefined);
  return typeof login === "string" && login ? login.toLowerCase() : null;
}

/**
 * Resolves node IDs to the org owning them. A node that cannot be seen with
 * any token is left out; one with no repository owner (a user, say) maps to
 * null. Resolved IDs are remembered (a node never changes owner, short of a
 * transfer); unresolved ones are asked again next time. Never throws.
 */
export class GhNodeOwnerResolver {
  private readonly fetchFn: typeof fetch;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly cacheSize: number;
  private readonly cache = new Map<string, string | null>();

  constructor(options: GhNodeOwnerResolverOptions = {}) {
    this.fetchFn = options.fetch ?? fetch;
    this.url = options.graphqlUrl ?? "https://api.github.com/graphql";
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.cacheSize = options.cacheSize ?? 5_000;
  }

  async resolve(
    ids: readonly string[],
    tokens: readonly string[],
  ): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    const missing: string[] = [];
    for (const id of ids) {
      if (this.cache.has(id)) out.set(id, this.cache.get(id) ?? null);
      else missing.push(id);
    }
    if (missing.length === 0) return out;
    const answers = await Promise.all(
      tokens.map((token) => this.ask(missing, token)),
    );
    for (const answer of answers) {
      for (const [id, owner] of answer) {
        if (!out.has(id) || (out.get(id) === null && owner !== null)) {
          out.set(id, owner);
        }
      }
    }
    for (const id of missing) {
      if (out.has(id)) this.remember(id, out.get(id) ?? null);
    }
    return out;
  }

  private remember(id: string, owner: string | null): void {
    this.cache.delete(id);
    this.cache.set(id, owner);
    while (this.cache.size > this.cacheSize) {
      const oldest = this.cache.keys().next().value as string;
      this.cache.delete(oldest);
    }
  }

  private async ask(
    ids: readonly string[],
    token: string,
  ): Promise<Map<string, string | null>> {
    const found = new Map<string, string | null>();
    try {
      const res = await this.fetchFn(this.url, {
        method: "POST",
        headers: {
          authorization: `token ${token}`,
          "content-type": "application/json",
          accept: "application/vnd.github+json",
        },
        body: JSON.stringify({ query: OWNER_OF_NODE, variables: { ids } }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return found;
      const body = (await res.json()) as {
        data?: { nodes?: Array<NodeShape | null> } | null;
      };
      const nodes = body?.data?.nodes;
      if (!Array.isArray(nodes)) return found;
      ids.forEach((id, i) => {
        const node = nodes[i];
        if (node && typeof node === "object") found.set(id, ownerOfNode(node));
      });
    } catch {
      // Unresolved: the error may echo the request, so it is not kept.
    }
    return found;
  }
}

// ─── Selection ───────────────────────────────────────────────────────────────

/** A refusal: the request is not forwarded, `refused` is shown to gh. */
export interface GhSocketRefusal {
  refused: string;
}

/** The held tokens selection chooses from. */
export interface GhHeldTokens {
  /** Lowercase org to token. */
  owners: ReadonlyMap<string, string>;
  defaultToken: string | null;
}

export interface SelectGhOrgTokenOptions {
  request: GhTargetRequest;
  /** The org from `GH_TOKEN=broker-managed:<org>`, if any. */
  override: string | null;
  held: GhHeldTokens;
  resolver: GhNodeOwnerResolver;
}

function orgList(held: GhHeldTokens): string {
  return [...held.owners.keys()].sort().join(", ");
}

function tokenForOrg(
  org: string,
  override: string | null,
  held: GhHeldTokens,
): string | GhSocketRefusal {
  if (override !== null && override !== org) {
    return {
      refused: `credential broker: the request names GitHub org '${org}' but GH_TOKEN names '${override}'; drop the override or make them match (override form: ${GH_OVERRIDE_HINT})`,
    };
  }
  return (
    held.owners.get(org) ?? {
      refused: `credential broker: no GitHub token for org '${org}' (held: ${orgList(held)}); check the agent's GitHub installations, or name an org with ${GH_OVERRIDE_HINT}`,
    }
  );
}

function twoOrgs(orgs: readonly string[]): GhSocketRefusal {
  return {
    refused: `credential broker: the request names more than one GitHub org (${orgs.join(", ")}); send one request per org, each with ${GH_OVERRIDE_HINT}`,
  };
}

/**
 * The token for a request when several org tokens are held, or a refusal.
 * See the module comment for the order.
 */
export async function selectGhOrgToken(
  options: SelectGhOrgTokenOptions,
): Promise<string | GhSocketRefusal> {
  const { request, override, held, resolver } = options;
  const targets = ghRequestTargets(request);
  if (targets.unreadable) {
    const named = override === null ? "" : ` (GH_TOKEN names '${override}')`;
    return {
      refused: `credential broker: cannot read this GraphQL document (it does not parse or is over ${MAX_GRAPHQL_TOKENS} tokens), so its GitHub org is unknown${named}; fix or split the query, and name its org with ${GH_OVERRIDE_HINT}`,
    };
  }
  if (targets.owners.length > 1) return twoOrgs(targets.owners);
  if (targets.owners.length === 1) {
    return tokenForOrg(targets.owners[0] as string, override, held);
  }
  if (targets.introspectionOnly) {
    const any =
      held.defaultToken ??
      held.owners.get([...held.owners.keys()].sort()[0] as string);
    if (any) return any;
  }
  if (targets.nodeIds.length > 0) {
    const resolved = await resolver.resolve(targets.nodeIds, [
      ...new Set(held.owners.values()),
    ]);
    const orgs = [
      ...new Set([...resolved.values()].filter((o): o is string => o !== null)),
    ].sort();
    if (orgs.length > 1) return twoOrgs(orgs);
    if (orgs.length === 1)
      return tokenForOrg(orgs[0] as string, override, held);
  }
  if (override !== null) return tokenForOrg(override, null, held);
  return {
    refused: `credential broker: cannot tell which GitHub org this request is for (held: ${orgList(held)}); name it for this command with ${GH_OVERRIDE_HINT}, e.g. GH_TOKEN=${OVERRIDE_PREFIX}${[...held.owners.keys()].sort()[0] ?? "<org>"} gh ...`,
  };
}
