import { describe, expect, it } from "bun:test";
import { join } from "node:path";

// admin-boot.ts holds the boot sequence and main.ts is the composition root
// that runs it. Calling startAdmin() would run migrations, open a DB pool and
// bind a socket, so both are asserted structurally against their source text
// (mirrors agent/src/index.boot-order.unit.test.ts).
const source = await Bun.file(join(import.meta.dir, "admin-boot.ts")).text();
const entrySource = await Bun.file(join(import.meta.dir, "main.ts")).text();

function position(marker: string): number {
  const at = source.indexOf(marker);
  expect(
    at,
    `boot marker missing from admin-boot.ts: ${marker}`,
  ).toBeGreaterThan(-1);
  return at;
}

function assertOrdered(markers: string[]): void {
  const positions = markers.map(position);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
}

describe("admin-boot.ts boot sequence", () => {
  it("keeps the documented boot order: DB, services, routes, template conversion, sweepers, serve, template seed, startup policy reconcile", () => {
    assertOrdered([
      'initSentry({ service: "admin" })',
      "await runMigrations();",
      "createAdminPrismaClient(",
      "makeSecretTokenCrypto()",
      "new AgentService(prisma,",
      "const provisioner = buildProvisioner(",
      "const resolvedExtensions = resolveAdminExtensions(",
      'root.get("/health"',
      'root.route("/agents", runtimeApp)',
      'root.route("/", adminApiApp)',
      "createAccountsApp(",
      "mountRouteContributions(root, resolvedExtensions.apiRoutes)",
      'root.route("/", adminUIApp)',
      "mountRouteContributions(root, resolvedExtensions.adminUiRoutes)",
      "await requireAllTypesConverted(",
      "new TrialExpiryWarningSweeper(",
      "new TrialExpirySweeper(",
      "new AuditRetentionSweeper(",
      "new AccountTrialWarningSweeper(",
      "new AccountTrialExpirySweeper(",
      "new GithubRepoRefresher(",
      "startBackgroundPasses(resolvedExtensions.backgroundPasses)",
      "const server = Bun.serve(",
      "const shutdown = registerGracefulShutdown(",
      "void runTemplateSeed(",
      "void backfillAgentGitHubAppsFromEnv(",
      "void runStartupPolicyReconcile(",
    ]);
  });

  it("measures requests before any other root middleware, and samples the pool and event loop", () => {
    assertOrdered([
      "createAdminPrismaClient(",
      "enablePoolMetrics(pool, sentryClient)",
      "enableEventLoopLag(sentryClient)",
      "const root = new Hono();",
      "mountRequestMetrics(root, sentryClient);",
      "root.use(",
      'root.get("/health"',
    ]);
  });

  it("passes crypto and anthropicFederationEnabled in the AgentService options bag", () => {
    const start = position("new AgentService(prisma,");
    const call = source.slice(start, source.indexOf("});", start));
    expect(call).toContain("crypto,");
    expect(call).toContain("anthropicFederationEnabled,");
  });

  it("backfills GitHub Apps from GH_APP_* env after migrations, non-fatal and without blocking serving (multi-github-apps 1.1)", () => {
    assertOrdered([
      "await runMigrations();",
      "const crypto = makeSecretTokenCrypto();",
      "const server = Bun.serve(",
      "void backfillAgentGitHubAppsFromEnv(",
      "dropCoveredLegacyGitHubAppEnv(",
      "[admin] github app backfill failed:",
    ]);
    expect(source).not.toContain("await backfillAgentGitHubAppsFromEnv(");
  });

  it("moves old Slack app env rows, then backfills missing app ids, non-fatal and without blocking serving", () => {
    assertOrdered([
      "await runMigrations();",
      "const server = Bun.serve(",
      "void slackApps\n    .moveFromEnv(console)",
      "[admin] slack app env move failed:",
      "backfillSlackAppIds({",
      "[admin] slack app id backfill failed:",
    ]);
    expect(source).not.toMatch(/await\s+slackApps\s*\.moveFromEnv\(/);
    expect(source).not.toContain("await backfillSlackAppIds(");
  });

  it("registers the GitHub repo refresher on its own interval, with env-driven config (GLC-1.4)", () => {
    assertOrdered([
      "resolveRefreshConfig(process.env)",
      "new GithubRepoRefresher(",
      "createStoredAppRefreshDiscovery(",
      "[github-repo-refresher] tick error:",
      "githubRefreshConfig.intervalMs",
    ]);
  });

  it("waits for the all-types templates to be converted before any background work or serving, so a failure stops the boot", () => {
    assertOrdered([
      "await runMigrations();",
      "const templateService = new AgentTemplateService(",
      "await requireAllTypesConverted(",
      "startBackgroundPasses(resolvedExtensions.backgroundPasses)",
      "const server = Bun.serve(",
    ]);
    // Nothing may catch it: main.ts exits on the rejection.
    const start = position("await requireAllTypesConverted(");
    const before = source.slice(0, start);
    expect(before.lastIndexOf("setInterval(")).toBe(-1);
    expect(source.slice(start, source.indexOf(";", start))).not.toContain(
      ".catch(",
    );
    expect(source.slice(start - 40, start)).not.toContain("try {");
  });

  it("applies the template seed after serving, through the template service, without blocking (TMK-3.2)", () => {
    assertOrdered(["const server = Bun.serve(", "void runTemplateSeed("]);
    expect(source).toContain("raw: process.env.SHIPWRIGHT_TEMPLATE_SEED");
    expect(source).not.toContain("await runTemplateSeed(");
  });

  it("mounts the console origin check on /admin/* after the audit middleware and before the console routes", () => {
    assertOrdered([
      "auditMiddleware(",
      "consoleOriginCheck({",
      'root.route("/", adminUIApp)',
    ]);
    expect(source.split("consoleOriginCheck({").length).toBe(2);

    // The root.use(...) call that wraps consoleOriginCheck({ ... }).
    const callAt = position("consoleOriginCheck({");
    const mountStart = source.lastIndexOf("root.use(", callAt);
    expect(mountStart).toBeGreaterThan(position("auditMiddleware("));
    const mountEnd = source.indexOf("\n  );", callAt);
    expect(mountEnd).toBeGreaterThan(callAt);
    const mount = source.slice(mountStart, mountEnd);

    expect(mount).toMatch(
      /^root\.use\(\s*"\/admin\/\*",\s*consoleOriginCheck\(\{/,
    );
    expect(mount.replace(/\s+/g, "")).toContain(
      "mode:parseConsoleOriginMode(process.env.SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK,)",
    );
  });

  it("mounts the ended-session check on every route, before any is registered, and gives sign-out the same store", () => {
    assertOrdered([
      "auditMiddleware(",
      "const endedSessions = new PrismaEndedSessionStore(prisma);",
      "endedSessionCheck({",
      'root.get("/health"',
      "mountPlatformApis(root,",
      "mountRouteContributions(root, resolvedExtensions.apiRoutes)",
      'root.route("/", adminUIApp)',
      "mountRouteContributions(root, resolvedExtensions.adminUiRoutes)",
    ]);
    expect(source.split("endedSessionCheck({").length).toBe(2);
    expect(source.replace(/\s+/g, "")).toContain(
      'root.use("*",endedSessionCheck({store:endedSessions,sessionSecret}));',
    );
    const start = position("createAdminUIApp({");
    const call = source.slice(start, position('root.route("/", adminUIApp)'));
    expect(call).toContain("    endedSessions,\n");
  });

  it("serves the CIMD client document on the root, ahead of every authenticated app", () => {
    assertOrdered([
      "const root = new Hono();",
      "mountClientMetadataDocument(root,",
      "mountPlatformApis(root,",
      'root.route("/", adminUIApp)',
    ]);
  });

  it("offers every client registration method to the connect service", () => {
    const start = position("new McpOAuthConnectService({");
    const call = source.slice(start, source.indexOf(": undefined;", start));
    expect(call).toContain("cimdRedirectUri: mcpOAuthCimdRedirectUri,");
    expect(call).toContain("storeDcrClientCache(mcpOAuthStore, serverId)");
    expect(source).toContain("redirectUri: mcpOAuthCimdRedirectUri,");
  });

  it("warns about retired security modes at boot, before the console origin check is mounted", () => {
    assertOrdered([
      "warnRetiredSecurityModes(process.env, console.warn);",
      "consoleOriginCheck({",
    ]);
  });

  it("feeds extension service deps into the platform app factories", () => {
    expect(source).toContain("...resolvedExtensions.apiDeps");
    expect(source).toContain("...resolvedExtensions.uiDeps");
  });

  it("only passes agent-detail card slots when an extension contributed some", () => {
    expect(source).toContain("resolvedExtensions.agentDetailCards.length > 0");
  });

  it("keeps the platform boot free of any coding extension import", () => {
    expect(source).not.toContain("coding-admin-extension");
    expect(source).not.toContain("./coding/");
    expect(source).not.toContain("AgentPhaseMethodologyService");
  });

  it("exports startAdmin(extensions) from admin-boot.ts", () => {
    expect(source).toContain("export async function startAdmin(");
  });
});

describe("main.ts composition root", () => {
  it("builds no services, routes or sweepers itself", () => {
    for (const forbidden of [
      "new Hono(",
      "const server = Bun.serve(",
      "setInterval(",
      "createAdminPrismaClient(",
      "new AgentService(",
    ]) {
      expect(entrySource).not.toContain(forbidden);
    }
    expect(entrySource.split("\n").length).toBeLessThan(80);
  });

  it("runs only when invoked as the main entry (import-safe)", () => {
    expect(entrySource).toContain("if (import.meta.main) {");
    expect(entrySource).toContain('"[admin] fatal startup error:"');
  });
});
