/**
 * Route authentication sweep: sends every route of an app an unauthenticated
 * request and reports the ones that answer with anything other than 401, 403
 * or a redirect to the login page.
 *
 * The app is described structurally so this module needs no hono dependency;
 * a hono app satisfies `SweepApp` as-is.
 */

export interface SweepApp {
  routes: ReadonlyArray<{ method: string; path: string }>;
  request(
    path: string,
    init?: { method?: string; redirect?: "manual" },
  ): Response | Promise<Response>;
}

export interface PublicRoute {
  method: string;
  path: string;
  reason: string;
}

export interface SweepOptions {
  /** Routes that are intentionally reachable without authentication. */
  publicRoutes?: ReadonlyArray<PublicRoute>;
  /** Path prefix a login redirect points at. Defaults to `/login`. */
  loginPath?: string;
}

export interface OpenRoute {
  method: string;
  path: string;
  status: number;
}

export interface SweepResult {
  /** Routes that answered an unauthenticated request without 401/403/login redirect. */
  open: OpenRoute[];
  /** Public-list entries that match no route. */
  stale: PublicRoute[];
  /** Number of distinct routes requested. */
  checked: number;
}

/** Replaces path parameters and wildcards with concrete placeholder values. */
export function fillPathParams(path: string): string {
  return path
    .replace(/:[A-Za-z0-9_]+(?:\{[^}]*\})?\??/g, "1")
    .replace(/\*/g, "x");
}

const key = (method: string, path: string) => `${method.toUpperCase()} ${path}`;

function isLoginRedirect(res: Response, loginPath: string): boolean {
  if (res.status < 300 || res.status > 399) return false;
  const location = res.headers.get("location");
  if (!location) return false;
  let pathname: string;
  try {
    pathname = new URL(location, "http://localhost").pathname;
  } catch {
    return false;
  }
  return pathname === loginPath || pathname.startsWith(`${loginPath}/`);
}

export async function sweepRouteAuth(
  app: SweepApp,
  options: SweepOptions = {},
): Promise<SweepResult> {
  const publicRoutes = options.publicRoutes ?? [];
  const loginPath = options.loginPath ?? "/login";
  const publicKeys = new Set(publicRoutes.map((p) => key(p.method, p.path)));
  const seen = new Set<string>();
  const open: OpenRoute[] = [];

  for (const route of app.routes) {
    // Middleware registrations (app.use) are listed with method ALL and a
    // wildcard path; an ALL entry on a concrete path is a real handler.
    const method = route.method.toUpperCase();
    if (method === "ALL" && route.path.includes("*")) continue;
    const k = key(route.method, route.path);
    if (seen.has(k)) continue;
    seen.add(k);
    if (publicKeys.has(k)) continue;

    const res = await app.request(fillPathParams(route.path), {
      method: method === "ALL" ? "GET" : method,
      redirect: "manual",
    });
    if (res.status === 401 || res.status === 403) continue;
    if (isLoginRedirect(res, loginPath)) continue;
    open.push({
      method,
      path: route.path,
      status: res.status,
    });
  }

  const stale = publicRoutes.filter((p) => !seen.has(key(p.method, p.path)));
  return { open, stale, checked: seen.size };
}

/** Runs the sweep and throws with an actionable message when anything is open or stale. */
export async function assertRoutesAuthenticated(
  app: SweepApp,
  options: SweepOptions = {},
): Promise<void> {
  const { open, stale } = await sweepRouteAuth(app, options);
  const lines: string[] = [];
  if (open.length > 0) {
    lines.push(
      "Routes answered an unauthenticated request without 401, 403 or a login redirect:",
      ...open.map((r) => `  ${r.method} ${r.path} -> ${r.status}`),
      "Add authentication to each route, or declare it public (method, path and reason) in the public list.",
    );
  }
  if (stale.length > 0) {
    lines.push(
      "Public-list entries match no route (stale, remove them):",
      ...stale.map((r) => `  ${r.method} ${r.path} (${r.reason})`),
    );
  }
  if (lines.length > 0) throw new Error(lines.join("\n"));
}
