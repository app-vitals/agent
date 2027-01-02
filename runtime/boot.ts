/**
 * agent/src/runtime/boot.ts
 * Agent runtime boot sequence, exported as startAgent(extensions).
 *
 * A consumer entry (agent/src/index.ts for the coding agent) calls startAgent
 * with the extension factories for its specialty — the runtime itself imports
 * no specialty module, so it can be extracted and shared.
 *
 * Boot order:
 *  1. ensureAgentHome
 *  2. Health server — binds immediately so kubelet probes stay green during setup
 *  3. runToolCacheStartup + runMiseStartup + installPlugins (defaults)
 *  4. Config sync — fetch AgentConfigBundle, apply env, install agent plugins (await first);
 *     each tick also (re)starts and refreshes the MCP proxy child
 *  5. reconcileTemplate + reconcileSystemCrons — best-effort, non-fatal
 *  6. Cron sync loop (60s)
 *  7. Slack Bolt Socket Mode app; once it is up, nudge the threads a restart
 *     interrupted (slack-restart-recovery.ts), then recover the extension's
 *     interrupted work
 *  8. Ready
 *
 * Right after step 1, startup recovery (startup-recovery.ts) marks the cron
 * runs the last process left unfinished and logs its start line.
 *
 * Graceful SIGTERM/SIGINT shutdown is registered before Step 3 (Slack can
 * start at Step 4): no new run starts, intake stops, active runs get up to
 * 30s, then the MCP proxy and credential broker stop (shutdown.ts).
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentConfigResponse } from "@app-vitals/agent-admin";
import {
  setChildEnvBrokerRouting,
  setChildEnvOperatorVars,
  setChildEnvPatHidden,
  setRuntimeGhPat,
} from "@app-vitals/agent-lib/child-env";
import { DEFAULT_ANTHROPIC_MODEL } from "@app-vitals/agent-lib/default-agent-env";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import {
  type AgentIdentity,
  initSentry,
  readAgentIdentity,
  redactAgentIdentity,
  setAgentIdentityTags,
} from "@app-vitals/agent-lib/sentry";
import * as Sentry from "@sentry/bun";
import { WebClient } from "@slack/web-api";
import nodeCron from "node-cron";
import { agentAccountStatusRef } from "./agent-account-status-ref.ts";
import {
  createConditionList,
  createScheduledRunGate,
} from "./agent-conditions.ts";
import {
  type AgentExtensionContext,
  type AgentExtensionFactory,
  composeExtensions,
  planCronSchedule,
  runPeriodicPasses,
} from "./agent-extension.ts";
import { agentFeaturesRef } from "./agent-features-ref.ts";
import { agentGitHubAppsRef } from "./agent-github-apps-ref.ts";
import { agentMarketplaceSourcesRef } from "./agent-marketplace-sources-ref.ts";
import { agentReposRef } from "./agent-repos-ref.ts";
import {
  agentSlackMembershipRef,
  resolveSlackMembership,
} from "./agent-slack-membership-ref.ts";
import { agentTrialExpiryRef } from "./agent-trial-expiry-ref.ts";
import { reportBakedMarketplaces } from "./baked-marketplaces-reporter.ts";
import { createBundleEnvSync } from "./bundle-env.ts";
import { createChatPoller } from "./chat-poller.ts";
import {
  HttpChatTokenReporter,
  NoopChatTokenReporter,
} from "./chat-token-reporter.ts";
import {
  createRunClaude,
  type EarlySessionIdCallback,
  type ProgressCallback,
  setLiveClaudeConfig,
} from "./claude.ts";
import { bunExec } from "./claude-version.ts";
import { cleanupAfterDaysRef } from "./cleanup-after-days-ref.ts";
import { detectRuntimeCliVersions } from "./cli-version.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { createRunCodex } from "./codex-runner.ts";
import {
  createConditionMessages,
  startConditionMessages,
  withCarriedConditions,
} from "./condition-messages.ts";
import {
  fetchReportedConditions,
  HttpConditionsReporter,
  startConditionsReporting,
} from "./conditions-reporter.ts";
import { createConfig } from "./config.ts";
import { createContextStampReader } from "./context-stamp.ts";
import {
  applyGitBrokerRewrite,
  type GitRewriteState,
} from "./credential-broker-git.ts";
import {
  hasEnabledCredentialRoutes,
  listEnabledCredentialRoutesOrNull,
  refreshChildEnvRouting,
} from "./credential-broker-routes.ts";
import {
  CredentialBrokerSupervisor,
  resolveCredentialBrokerPort,
} from "./credential-broker-supervisor.ts";
import { reportCronFailure } from "./cron-failure-reporter.ts";
import type { CronHandlerDeps } from "./cron-handler.ts";
import { handleCronRequest } from "./cron-handler.ts";
import { createRunNowHonourer } from "./cron-run-now.ts";
import {
  HttpCronRunReporter,
  NoopCronRunReporter,
} from "./cron-run-reporter.ts";
import { reconcileCronTasks, type ScheduledEntry } from "./cron-sync.ts";
import {
  createDispatchingRunner,
  resolveRuntime,
} from "./dispatching-runner.ts";
import { markdownToSlack } from "./format.ts";
import { applyGhRouting } from "./gh-routing.ts";
import {
  type AppTokenSink,
  buildGitHubAuthDeps,
  createPatBrokerPublisher,
  patHiddenFor,
  syncBrokerPatHiding,
} from "./github-auth-deps.ts";
import {
  githubAuthActiveRef,
  githubInstallationsManagerRef,
  reconcileGitHubInstallations,
  startGitHubAuthIfPossible,
} from "./github-auth-startup.ts";
import {
  HttpGitHubInstallationsReporter,
  NoopGitHubInstallationsReporter,
} from "./github-installations-reporter.ts";
import { GitHubPatHolder } from "./github-pat.ts";
import {
  claudeVersionState,
  cliVersionState,
  DEFAULT_HEALTH_PORT,
  markSlackConnected,
  markSlackDisconnected,
  pluginHealthState,
  startHealthServer,
} from "./health.ts";
import { HttpChatServiceClient } from "./http-chat-service-client.ts";
import { buildLogPrefix } from "./log-prefix.ts";
import { rewriteAllowedToolsToProxy } from "./mcp-proxy-namespace.ts";
import { McpProxySupervisor } from "./mcp-proxy-supervisor.ts";
import { createModelLoginWatch } from "./model-login.ts";
import { validatePiperVoice } from "./piper-voice.ts";
import {
  createPluginSyncGate,
  pluginSyncDesired,
  trackExecFailures,
} from "./plugin-sync-gate.ts";
import { createActivePluginManager } from "./plugins/active.ts";
import { installedPluginVersion } from "./plugins/lookup.ts";
import {
  type PluginManagerFactory,
  resolvePluginManager,
} from "./plugins/resolve.ts";
import { makeProcessNonDumpable, type PrctlFn } from "./process-hardening.ts";
import {
  createRepoAccessProbe,
  createRepoAccessTokenFor,
} from "./repo-access-probe.ts";
import { createRunErrorClassifier } from "./run-error-classifier.ts";
import {
  createIgnoredBundleCredentialWarner,
  RuntimeCredentialSource,
  withRuntimeCredentials,
} from "./runtime-credentials.ts";
import { threadSessionHooks } from "./runtime-sessions.ts";
import { sessionActivity } from "./session-activity.ts";
import {
  createFileSessionStore,
  startSessionPruner,
  threadKey,
} from "./sessions.ts";
import {
  defaultExec,
  ensureAgentHome,
  installPlugins,
  runMiseStartup,
} from "./setup.ts";
import { setupGitHubAuth } from "./setup-github-auth.ts";
import { HttpShipwrightRuntimeClient } from "./shipwright-runtime-client.ts";
import {
  createRunGate,
  runShutdownSequence,
  type ShutdownStep,
} from "./shutdown.ts";
import { singleFlight } from "./single-flight.ts";
import { createSlackApp, hasSlackCredentials } from "./slack.ts";
import { createSlackPendingStore } from "./slack-restart-recovery.ts";
import {
  type StartableSlackApp,
  slackClientRef,
  startSlackIfPossible,
} from "./slack-startup.ts";
import { sendBackOnlineDm } from "./startup-dm.ts";
import {
  createStartupRecovery,
  markInterruptedCronRuns,
} from "./startup-recovery.ts";
import {
  buildProductionDeps as buildSyncConfigCloneDeps,
  syncClonedRepos,
} from "./sync-config-clone.ts";
import { runToolCacheCap } from "./tool-cache-cap.ts";
import { runToolCacheStartup } from "./tool-cache-env.ts";
import { resolveDisplayName, resolveUserEmail } from "./users.ts";
import {
  buildVoiceConfig,
  synthesizeSpeech as synthesizeSpeechStatic,
  transcribeAudio as transcribeAudioStatic,
} from "./voice.ts";
import {
  buildProductionDeps as buildWorktreeReaperDeps,
  reconcileStaleWorktrees,
} from "./worktree-reaper.ts";

export interface StartAgentOptions {
  /** Test seam: injected prctl for process hardening. */
  prctl?: PrctlFn;
  /** Test seam: platform override for process hardening. */
  platform?: NodeJS.Platform;
  /** Test seam: builds the plugin manager for the active runtime. */
  pluginManagerFactory?: PluginManagerFactory;
  /** Test seam: clock for the pause conditions (agent-conditions.ts). */
  clock?: Clock;
  /** Test seam: the shutdown drain's settle window (shutdown.ts). */
  shutdownSettleMs?: number;
}

export async function startAgent(
  extensions: AgentExtensionFactory[] = [],
  options: StartAgentOptions = {},
): Promise<void> {
  // First thing, before any config or secret is read. Throws on Linux if the
  // prctl fails, aborting startup rather than running exposed.
  makeProcessNonDumpable(options.prctl, options.platform);
  const agentHome = process.env.AGENT_HOME ?? "/data/agent-home";
  // Before anything spawns a child: this takes the entrypoint's handoff out of
  // process.env. A removed override of a tool cache var goes back to the
  // runtime default.
  const applyBundleEnv = createBundleEnvSync({
    afterRemoval: () => runToolCacheStartup(agentHome),
  });
  // What the operator set for this agent: a credential route's own variables
  // replace any other value a child would inherit.
  setChildEnvOperatorVars(applyBundleEnv.suppliedNames);
  const { config } = createConfig(agentHome);

  // Discovery-based startup validation: fail loudly now (log) rather than
  // silently at speak time if PIPER_VOICE doesn't match a baked voice.
  const resolvedPiperVoice = validatePiperVoice(config.voice.piperVoice);
  console.log(`[agent] piper voice resolved: ${resolvedPiperVoice}`);

  // ─── Agent ID (hoisted for use in console monkeypatch) ────────────────────────

  const agentId = config.shipwright.agentId;

  // ─── Timestamp + agent ID prefix ──────────────────────────────────────────────

  for (const level of ["log", "warn", "error"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      const timestamp = new Date().toISOString();
      const prefix = buildLogPrefix(agentId, timestamp);
      orig(prefix, ...args);
    };
  }

  // ─── Sentry (no-op when SENTRY_DSN is unset) ─────────────────────────────────
  // Placed AFTER the console monkeypatch above so Sentry's consoleLoggingIntegration
  // wraps on top of it — this captures clean log args in Sentry while local
  // output keeps its timestamp prefix.

  initSentry({ service: "agent", agentId });

  // ─── Step 1: Agent home ───────────────────────────────────────────────────────

  ensureAgentHome(config.paths.home);
  console.log(`[agent] agent home initialized: ${config.paths.home}`);

  // ─── Startup recovery ─────────────────────────────────────────────────────────

  const { apiUrl, apiKey } = config.shipwright;
  // Messages not answered yet, so a restart can nudge their threads.
  const slackPending = createSlackPendingStore({
    file: join(config.paths.workspace, "state", "slack-pending.json"),
  });
  const recovery = createStartupRecovery({
    startedAt: new Date(Date.now() - process.uptime() * 1000),
    markInterruptedRuns:
      apiUrl && apiKey && agentId
        ? (startedBefore, signal) =>
            markInterruptedCronRuns({
              apiUrl,
              agentId,
              apiKey,
              startedBefore,
              signal,
            })
        : undefined,
    // Read from the records, so it is known even if Slack never starts.
    counts: [
      {
        field: "slack_threads",
        count: async () =>
          (await slackPending.countInterruptedThreads?.()) ?? 0,
      },
    ],
  });
  // Not awaited: startup goes on. shutdown() waits for the line.
  const recoveryStarted = recovery.start();

  // ─── Step 2: Health server ────────────────────────────────────────────────────
  // Bind before mise/plugin install so kubelet liveness probes don't time out
  // during a slow toolchain install (e.g. compiling Python from source).

  const slackClock = SystemClock();
  const sessions = createFileSessionStore(config.paths.sessions);
  // DTW-1.3: make the store's TTL prune real. Slack thread keys are re-read (so
  // they expire lazily via get()), but a dev-task dispatch's per-dispatch session
  // key is written once and never read again — its owning resume loop clears it
  // on exit, and this sweep is the backstop for the ones an abrupt process kill
  // strands.
  startSessionPruner(sessions, "sessions.json");
  // Each runner keeps its own key namespace in this store (runtime-sessions.ts);
  // callers outside a runner follow the live runtime through this view.
  const threadSessions = threadSessionHooks(sessions);

  // Slack is optional (see Step 7 + startSlackIfPossible in slack-startup.ts).
  // Building a WebClient around an empty token would make every downstream
  // call fail with `invalid_auth` instead of being skipped, so a chat-only
  // agent gets no client at all and callers branch on `undefined`.
  //
  // buildSlackAppConfig() reads live process.env rather than the static
  // `config` snapshot taken above at module-load time — SLK-1.1: credentials
  // saved to the admin DB after boot only reach this process via syncConfig()'s
  // bundle env sync (bundle-env.ts), so re-reading `config.slack.*`
  // here would keep seeing the boot-time (absent) values forever.
  // COS-62.1: voice settings are likewise resolved from live process.env at
  // call time (per-agent ELEVENLABS_* arrive via syncConfig after boot). The
  // config arg the call sites pass is the boot snapshot and is ignored.
  const synthesizeSpeech: typeof synthesizeSpeechStatic = (
    text,
    _cfg,
    ...rest
  ) => synthesizeSpeechStatic(text, buildVoiceConfig(), ...rest);
  const transcribeAudio: typeof transcribeAudioStatic = (path, _cfg, ...rest) =>
    transcribeAudioStatic(path, buildVoiceConfig(), ...rest);
  // Closed first on shutdown: no run starts after it (see shutdown() below).
  const runGate = createRunGate();
  function buildSlackAppConfig() {
    return {
      botToken: process.env.SLACK_BOT_TOKEN ?? "",
      appToken: process.env.SLACK_APP_TOKEN ?? "",
      signingSecret: process.env.SLACK_SIGNING_SECRET ?? "",
    };
  }
  // Reasons not to start scheduled runs right now. Each runtime's runner is
  // watched, so a login problem is noticed whatever kind of run hit it.
  const conditionsClock = options.clock ?? SystemClock();
  // Login conditions are also announced on Slack (condition-messages.ts). The
  // links to the fix come with each config sync.
  let fixLinks: AgentConfigResponse["fixLinks"];
  const conditionMessages = createConditionMessages({
    clock: conditionsClock,
    restore:
      apiUrl && apiKey && agentId
        ? () => fetchReportedConditions({ apiUrl, agentId, apiKey })
        : undefined,
    getSlack: slackClientRef.get,
    getFixLinks: () => fixLinks,
  });
  const conditions = createConditionList({
    clock: conditionsClock,
    onEnd: conditionMessages.ended,
  });
  const modelLogin = createModelLoginWatch({
    conditions,
    onLoginReplaced: conditionMessages.loginReplaced,
  });
  const createWatchedRunners = (store: typeof sessions) => ({
    claude: modelLogin.watch(
      "claude",
      createRunClaude(
        Bun.spawn,
        store,
        undefined,
        config.paths.workspace,
        process.env.SENTRY_DSN ? Sentry : undefined,
        undefined,
        undefined,
        undefined,
        config.claude.timeoutMs,
        config.claude.idleTimeoutMs,
      ),
    ),
    codex: modelLogin.watch(
      "codex",
      createRunCodex({
        sessions: store,
        workspace: config.paths.workspace,
        sentryClient: process.env.SENTRY_DSN ? Sentry : undefined,
        timeoutMs: config.claude.timeoutMs,
        idleTimeoutMs: config.claude.idleTimeoutMs,
      }),
    ),
  });
  const runner = runGate.guard(
    createDispatchingRunner({ runners: createWatchedRunners(sessions) }),
  );

  const cronRunReporter =
    config.shipwright.apiUrl &&
    config.shipwright.apiKey &&
    config.shipwright.agentId
      ? new HttpCronRunReporter({
          apiUrl: config.shipwright.apiUrl,
          agentId: config.shipwright.agentId,
          apiKey: config.shipwright.apiKey,
        })
      : undefined;

  // The one check before any scheduled run, loop or generic.
  const runUnlessPaused = createScheduledRunGate({
    conditions,
    resolveRuntime,
    modelRunsStarted: modelLogin.runsStarted,
    cronRunReporter,
    metrics: process.env.SENTRY_DSN ? Sentry.metrics : undefined,
    clock: conditionsClock,
  });

  const chatTokenReporter =
    config.shipwright.apiUrl &&
    config.shipwright.apiKey &&
    config.shipwright.agentId
      ? new HttpChatTokenReporter({
          apiUrl: config.shipwright.apiUrl,
          agentId: config.shipwright.agentId,
          apiKey: config.shipwright.apiKey,
        })
      : new NoopChatTokenReporter();

  // The agent's GitHub PAT: the runtime credential record first, else a
  // GH_TOKEN the deployment set (github-pat.ts). A record PAT stays out of
  // process.env; the runtime's own gh calls read it from here.
  const githubPat = new GitHubPatHolder();
  setRuntimeGhPat(() => githubPat.pat());

  const githubInstallationsReporter =
    config.shipwright.apiUrl &&
    config.shipwright.apiKey &&
    config.shipwright.agentId
      ? new HttpGitHubInstallationsReporter({
          apiUrl: config.shipwright.apiUrl,
          agentId: config.shipwright.agentId,
          apiKey: config.shipwright.apiKey,
          repoAccessProbe: createRepoAccessProbe({
            fetch,
            clock: SystemClock(),
            log: (message) => console.log(message),
            getRepos: () => agentReposRef.get(),
            isEnabled: () => agentFeaturesRef.get()?.repoAccessCheck === true,
            tokenFor: createRepoAccessTokenFor(
              () => githubInstallationsManagerRef.get(),
              process.env,
              () => githubPat.pat(),
            ),
          }),
        })
      : new NoopGitHubInstallationsReporter();

  // PMK-1.4: report the image's baked marketplace names to admin once at boot
  // (overwrite, read-only visibility). Never throws; skipped when not wired.
  if (
    config.shipwright.apiUrl &&
    config.shipwright.apiKey &&
    config.shipwright.agentId
  ) {
    void reportBakedMarketplaces({
      apiUrl: config.shipwright.apiUrl,
      agentId: config.shipwright.agentId,
      apiKey: config.shipwright.apiKey,
    });
  }

  // The active runtime's plugin manager: the cron preCheck `plugin:script`
  // lookup and the context stamp's plugin version both read its installed
  // state, so neither depends on Claude's installed_plugins.json.
  const activePlugins = createActivePluginManager({
    execFn: defaultExec,
    cwd: config.paths.workspace,
  });
  // /health reports the active runtime's installed plugin versions.
  pluginHealthState.current = activePlugins.current;

  // Always-loaded-context stamp (context-stamp.ts): fingerprints the workspace
  // CLAUDE.md + its imports + no-`paths` rules + the plugin version, read once
  // per run so cron-run rows can be grouped by what the model was given. The
  // plugin version is the active runtime's installed shipwright version.
  const contextStamp = createContextStampReader({
    workspace: config.paths.workspace,
    pluginVersion: () =>
      installedPluginVersion(activePlugins.current(), "shipwright"),
    claudeCodeVersion: () => claudeVersionState.version,
  });

  const cronDeps: CronHandlerDeps = {
    activePlugins,
    // SLK-1.1: a getter, not a plain field — Slack may start after boot (see
    // slack-startup.ts's startSlackIfPossible()), so cron dispatch must read
    // the live slackClientRef on every fire rather than closing over a
    // boot-time `undefined` forever.
    get slack() {
      return slackClientRef.get();
    },
    runner: (
      message: string,
      onProgress?: ProgressCallback,
      extraEnv?: Record<string, string>,
      onEarlySessionId?: EarlySessionIdCallback,
    ) =>
      runner(
        message,
        undefined,
        onProgress,
        undefined,
        extraEnv,
        onEarlySessionId,
      ),
    formatter: markdownToSlack,
    onSession: threadSessions.onSession,
    synthesizeSpeechFn: synthesizeSpeech,
    voiceConfig: config.voice,
    workspace: config.paths.workspace,
    alertsChannel: config.alerts.channel,
    cronRunReporter,
    agentId: config.shipwright.agentId,
    contextStamp,
  };

  // ARD-3.1: the specialty extension seam (agent-extension.ts). The consumer
  // entry (index.ts for the coding agent) passes the extension factories; they
  // are built here (after every dep they need exists, before config sync / cron
  // sync call their hooks) and composed into the single extension the rest of
  // boot talks to.
  const extensionContext: AgentExtensionContext = {
    config,
    runner,
    sessions,
    cronRunReporter,
    contextStamp,
    sentryClient: process.env.SENTRY_DSN ? Sentry : undefined,
    conditions,
  };
  const extension = composeExtensions(
    extensions.map((createExtension) => createExtension(extensionContext)),
  );

  // SLK-1.1: shared Slack-start deps, built once so both the Step 4
  // (config-sync) and Step 7 (boot) call sites of startSlackIfPossible()
  // operate on the same module-scope `app`/client-ref state — a start from
  // either call site is visible to the other via isAppStarted()/slackClientRef.
  let app: ReturnType<typeof createSlackApp> | undefined;

  let slackNudge: (() => Promise<void>) | undefined;
  // A no-op until Slack has started; each record is handed out only once.
  function nudgeInterruptedSlackThreads() {
    if (app) void slackNudge?.();
  }

  function buildSlackApp() {
    return createSlackApp(
      (
        message: string,
        sessionKey?: string,
        onProgress?: ProgressCallback,
        signal?: AbortSignal,
        extraEnv?: Record<string, string>,
      ) => runner(message, sessionKey, onProgress, signal, extraEnv),
      markdownToSlack,
      threadKey,
      undefined, // appFactory — default Bolt App
      buildSlackAppConfig(),
      process.env.SENTRY_DSN ? Sentry : undefined,
      undefined, // fileDownloaderFn — default
      config.voice,
      transcribeAudio, // transcribeAudioFn — live-env wrapper
      synthesizeSpeech,
      (userId, client) => resolveDisplayName(userId, client),
      undefined, // botUserId — resolved by Bolt
      undefined, // conversationsRepliesFn — default
      threadSessions.hasSession,
      undefined, // blocksConverter — default
      chatTokenReporter,
      (userId, client) => resolveUserEmail(userId, client),
      agentSlackMembershipRef,
      agentTrialExpiryRef,
      agentAccountStatusRef,
      createRunErrorClassifier(),
      {
        store: slackPending,
        isStopping: runGate.isClosed,
        bindNudge: (nudge) => {
          slackNudge = nudge;
        },
      },
    );
  }

  const slackStartDeps = {
    buildSlackConfig: buildSlackAppConfig,
    hasSlackCredentials,
    isAppStarted: () => app !== undefined,
    createSlackApp: buildSlackApp,
    setApp: (started: StartableSlackApp) => {
      app = started as ReturnType<typeof createSlackApp>;
      // A start that resolved after shutdown began: close the socket again
      // (shutdown() had no app to stop yet).
      if (runGate.isClosed()) {
        void app.stop().catch((err: unknown) => {
          console.error("[agent] app.stop() failed:", errorMessage(err));
        });
      }
    },
    createSlackClient: () => new WebClient(buildSlackAppConfig().botToken),
    setSlackClient: slackClientRef.set,
    markSlackConnected: () => {
      if (!runGate.isClosed()) markSlackConnected();
    },
    sendBackOnlineDm: async (client: WebClient) => {
      if (runGate.isClosed()) return;
      await sendBackOnlineDm(client, config.owner.user);
    },
  };

  // ABF-2.1: shared GitHub-App-auth-start deps, built once so syncConfig()'s
  // retry call site (below) reuses the same live process.env reference and
  // production wiring (spawnSync/token sink)
  // as entrypoint-main.ts's one-shot boot call — see github-auth-deps.ts.
  // Unlike Slack, there is no boot-time call site here: entrypoint-main.ts
  // already runs setupGitHubAuth() once at boot in its own (separate)
  // process, and this process's first syncConfig() tick (awaited below,
  // before Step 5) is this process's own "boot" for GitHub App auth.
  // The agent's GitHub tokens go to the credential broker's memory
  // (credential-broker-supervisor.ts), never to disk.
  const gitHubTokenRouting: {
    broker: CredentialBrokerSupervisor | undefined;
  } = { broker: undefined };
  const appTokenSink: AppTokenSink = {
    publish: (input) => gitHubTokenRouting.broker?.setAppTokens(input),
  };
  const publishPatToBroker = createPatBrokerPublisher({
    sink: appTokenSink,
    env: process.env as Record<string, string | undefined>,
    isAppActive: githubAuthActiveRef.isActive,
    getPat: () => githubPat.pat(),
  });
  const githubAuthStartDeps = {
    getApps: agentGitHubAppsRef.get,
    isActive: githubAuthActiveRef.isActive,
    markActive: () => githubAuthActiveRef.setActive(true),
    setupGitHubAuth: () =>
      setupGitHubAuth(
        buildGitHubAuthDeps({
          withInstallations: true,
          appTokenSink,
          installationsReporter: githubInstallationsReporter,
        }),
      ),
  };

  // RSF-4.1: shared auto-clone deps for syncConfig()'s repo-clone step, built
  // once so reposDir (join(config.paths.workspace, "repos") — the convention
  // confirmed by setup.ts/worktree-reaper.ts/pr-state-reconciler.ts/
  // check-helpers.ts) and getScopedRepos (agentReposRef.get, read live on every
  // call) aren't re-wired per tick.
  const syncConfigCloneDeps = buildSyncConfigCloneDeps({
    getScopedRepos: agentReposRef.get,
    reposDir: join(config.paths.workspace, "repos"),
  });

  // ─── Graceful shutdown ────────────────────────────────────────────────────────
  // Registered before the slow steps: Slack can start at Step 4, so a signal
  // during boot must drain too. Everything shutdown() stops is declared here
  // and filled in by the steps below.

  // MCP proxy (mcp-proxy-supervisor.ts): a non-dumpable child that fetches its
  // backend registry and credentials from the admin API with the runtime key
  // (handed over stdin, never env or argv) and is the one MCP server written
  // into ~/.claude.json. Started and refreshed by every config-sync tick.
  let mcpProxy: McpProxySupervisor | undefined;
  // Credential broker (credential-broker-supervisor.ts): a second non-dumpable
  // child, a loopback forwarder that injects route credentials. Opt-in: it is
  // only started once the agent has an enabled http credential route in
  // admin, so agents without routes see no change.
  let credentialBroker: CredentialBrokerSupervisor | undefined;
  let chatPoller: ReturnType<typeof createChatPoller> | undefined;
  const cronTasks = new Map<
    string,
    ScheduledEntry<ReturnType<typeof nodeCron.schedule>>
  >();
  /** The config-sync, cron-sync and periodic-pass intervals. */
  const syncTimers: ReturnType<typeof setInterval>[] = [];

  // Report the pause conditions to the admin, for the agent overview.
  const stopConditionsReporting =
    config.shipwright.apiUrl &&
    config.shipwright.apiKey &&
    config.shipwright.agentId
      ? startConditionsReporting(
          withCarriedConditions(
            new HttpConditionsReporter({
              apiUrl: config.shipwright.apiUrl,
              agentId: config.shipwright.agentId,
              apiKey: config.shipwright.apiKey,
            }),
            conditionMessages,
          ),
          conditions,
        )
      : undefined;
  const stopConditionMessages = startConditionMessages(
    conditionMessages,
    conditions,
  );

  async function shutdown(signal: string) {
    if (runGate.isClosed()) return;
    runGate.close();
    console.log(`[agent] received ${signal}, beginning graceful shutdown`);
    markSlackDisconnected(slackClock);
    for (const timer of syncTimers) clearInterval(timer);
    stopConditionsReporting?.();
    stopConditionMessages();

    // Intake first, so no new work arrives during the drain.
    const stopIntake: ShutdownStep[] = [...cronTasks].map(([id, { task }]) => ({
      name: `cron ${id}`,
      run: async () => {
        await task.stop();
        console.log(`[agent] cron unscheduled on shutdown: ${id}`);
      },
    }));
    cronTasks.clear();
    stopIntake.push({ name: "chat poller", run: () => chatPoller?.stop() });
    // Skipped when Slack never started (offline mode).
    const slackApp = app;
    if (slackApp) {
      stopIntake.push({
        name: "slack",
        run: async () => {
          await slackApp.stop();
          console.log("[agent] Slack app stopped");
        },
      });
    }

    await runShutdownSequence({
      stopIntake,
      activeCount: () => sessionActivity.activeCount(),
      settleMs: options.shutdownSettleMs,
      // Active runs call tools through these, so they stop after the drain.
      // Each child would also exit once our end of its stdin closes.
      stopServices: [
        { name: "mcp proxy", run: () => mcpProxy?.stop() },
        { name: "credential broker", run: () => credentialBroker?.stop() },
      ],
    });

    // A stop during boot can get here before the start line is out.
    await recoveryStarted;
    console.log("[agent] shutdown complete");
    process.exit(0);
  }

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  const healthPort = Number(
    process.env.SHIPWRIGHT_HEALTH_PORT ?? DEFAULT_HEALTH_PORT,
  );
  // Probe every CLI: the runtime is re-resolved per run, so a config sync can
  // switch it live. claudeCodeVersion stays the Claude CLI's version; /health
  // picks the active runtime's entry at read time.
  const cliVersions = await detectRuntimeCliVersions(bunExec);
  cliVersionState.versions = cliVersions;
  claudeVersionState.version = cliVersions.claude;
  console.log(`[agent] claude code version: ${cliVersions.claude}`);
  console.log(`[agent] codex cli version: ${cliVersions.codex}`);
  // Every await below may outlast a stop signal; boot goes no further then.
  if (runGate.isClosed()) return;
  startHealthServer(healthPort, slackClock);
  console.log(`[agent] health server on port ${healthPort}`);

  // ─── Step 3: tool caches, mise shims + default plugins ──────────────────────────────────────────

  runToolCacheStartup(config.paths.home);
  console.log("[agent] tool caches pinned to the persistent volume");
  await runMiseStartup(config.paths.home);
  console.log("[agent] mise startup complete");
  if (runGate.isClosed()) return;

  await installPlugins(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    resolvePluginManager(
      { execFn: defaultExec, cwd: process.cwd() },
      options.pluginManagerFactory,
    ),
  );
  // The install ran through its own manager; reload the active one so
  // /health and plugin lookups see what was installed (Codex holds it in memory).
  await activePlugins.refresh?.();
  console.log("[agent] default plugin install complete");
  if (runGate.isClosed()) return;

  // ─── Runtime client ───────────────────────────────────────────────────────────

  const runtimeClient =
    config.shipwright.apiUrl && config.shipwright.apiKey
      ? new HttpShipwrightRuntimeClient({
          apiUrl: config.shipwright.apiUrl,
          apiKey: config.shipwright.apiKey,
        })
      : null;

  // ─── Step 4: Config sync ──────────────────────────────────────────────────────

  if (runtimeClient && agentId) {
    let configNotFoundLogged = false;
    // Runtime-only credentials (Slack tokens, voice keys, the tools token):
    // read from the record only; a bundle value
    // under these names is ignored.
    const runtimeCredentialSource = new RuntimeCredentialSource({
      apiUrl: config.shipwright.apiUrl ?? "",
      agentId,
      apiKey: config.shipwright.apiKey ?? "",
    });

    // Names (never values) of bundle copies dropped with no record value,
    // logged once per process so an unmigrated agent says why Slack, voice
    // or admin calls are missing.
    const warnIgnoredBundleCredentials = createIgnoredBundleCredentialWarner();
    const pluginSyncGate = createPluginSyncGate();
    // The agent's name and account from the last fetched bundle, tagged on
    // error reports here and handed to the hardened children.
    let agentIdentity: AgentIdentity = {};
    const childIdentity = () => redactAgentIdentity(agentIdentity);
    /** One bundle sync; true when the bundle was fetched and applied. */
    async function syncConfig(): Promise<boolean> {
      if (!runtimeClient || !agentId) return false;
      try {
        const bundle = await runtimeClient.getAgentConfigBundle(agentId);
        configNotFoundLogged = false;
        // First, so a failure in the rest of this sync is already tagged.
        agentIdentity = readAgentIdentity(bundle);
        setAgentIdentityTags(agentIdentity);
        fixLinks = bundle.fixLinks;

        // Apply env vars — log changed keys (mask values). WIF-2.1: under
        // federation the Anthropic credential keys never reach process.env,
        // even if a stale admin still serves them. Runtime-only credentials
        // come from the record only (a bundle copy is dropped), and vars
        // the merged env stops supplying are restored or deleted. A 404/503
        // from the record endpoint keeps the last good record values, so only
        // a successful record response can remove one.
        // A record GH_TOKEN is held by githubPat, never applied to the env.
        const runtimeCredentials = await runtimeCredentialSource.refresh();
        warnIgnoredBundleCredentials(bundle.env, runtimeCredentials);
        const effectiveEnv = withRuntimeCredentials(
          bundle.env,
          runtimeCredentials,
        );
        const changed = githubPat.applyEnv(runtimeCredentials, () =>
          applyBundleEnv(effectiveEnv),
        );
        // Messages first: they word an ended condition by the runtime in use.
        const runtimeInUse = resolveRuntime();
        conditionMessages.runtimeInUse(runtimeInUse);
        modelLogin.onConfigSync(runtimeInUse);
        if (changed.length > 0) {
          console.log(`[config-sync] updated: ${changed.join(", ")}`);
        }

        // Sync allowed tools
        const allowedTools = rewriteAllowedToolsToProxy(
          bundle.allowedTools ?? [],
        );
        if (allowedTools.length > 0) {
          process.env.AGENT_ALLOWED_TOOLS = JSON.stringify(allowedTools);
        }

        // Push new config into the live claude runner
        setLiveClaudeConfig({
          // Not config.claude.model: that boot snapshot may hold a bundle
          // value that has since been removed.
          model: process.env.ANTHROPIC_MODEL ?? DEFAULT_ANTHROPIC_MODEL,
          fallbackModel: process.env.ANTHROPIC_FALLBACK_MODEL,
          effortLevel: process.env.ANTHROPIC_EFFORT_LEVEL,
          allowedTools,
        });

        // Install agent-specific plugins from bundle (non-fatal)
        // An empty bundle still reconciles (the last row may have been removed).
        // Gated: only when the plugins or marketplaces changed, or the refresh
        // interval has passed (see plugin-sync-gate.ts).
        const agentPlugins = bundle.plugins ?? [];
        await pluginSyncGate
          .run(
            pluginSyncDesired(resolveRuntime(), {
              plugins: agentPlugins,
              marketplaces: bundle.marketplaces,
            }),
            async () => {
              // installPlugins never throws and only warns on a failed
              // command, so watch the exit codes: a failed run must retry on
              // the next tick, not wait out the refresh interval.
              const tracked = trackExecFailures(defaultExec);
              await installPlugins(
                tracked.exec,
                undefined,
                agentPlugins,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                bundle.marketplaces,
                resolvePluginManager(
                  { execFn: tracked.exec, cwd: process.cwd() },
                  options.pluginManagerFactory,
                ),
              );
              await activePlugins.refresh?.();
              return !tracked.failed();
            },
          )
          .catch((err) =>
            console.warn(
              "[config-sync] agent plugin install failed (non-fatal):",
              (err as Error).message,
            ),
          );

        // Sync the agent's scoped repos live ref
        agentReposRef.set(bundle.repos);
        // Marketplace repos join the repos in a routed agent's token limit.
        agentMarketplaceSourcesRef.set(
          (bundle.marketplaces ?? []).map((m) => m.source),
        );
        // The agent's GitHub Apps (multi-github-apps): read by the
        // installations manager on the reconcile below.
        agentGitHubAppsRef.set(bundle.apps);

        // MGI-2.4: re-run GitHub App installation discovery against the new
        // scope — a no-op until App auth has activated via the installations
        // manager (startGitHubAuthIfPossible below). Never starts a second
        // refresh interval; reconcile() itself never throws.
        await reconcileGitHubInstallations(
          githubInstallationsManagerRef,
          agentReposRef,
        );

        // Specialty extension: the coding extension syncs the PR-policy refs
        // (review/patch author allowlists, allow-self-review, cleanup-merged-
        // worktrees) here.
        extension.onConfigSync?.(bundle);

        // Sync the agent's Slack-membership-restriction live ref
        agentSlackMembershipRef.set(
          resolveSlackMembership(
            bundle.restrictSlackToMembers,
            bundle.memberEmails,
          ),
        );

        // Sync the agent's trial-expiry live ref (ATE-3.1) — read by
        // agent/src/runtime/slack.ts's isTrialExpired() gate to block Slack access
        // once the trial has passed.
        agentTrialExpiryRef.set(
          bundle.trialExpiresAt ? new Date(bundle.trialExpiresAt) : null,
        );

        // Sync the agent's owning-account status live ref (SSP-8.3) — read by
        // agent/src/runtime/slack.ts's isAccountPaused() gate to pause Slack access
        // while the account is suspended or trial_expired.
        agentAccountStatusRef.set(bundle.accountStatus ?? null);

        // Sync the agent's cleanup-after-days live ref (APM-1.6) — read by the
        // runtime's worktree reaper.
        cleanupAfterDaysRef.set(bundle.cleanupAfterDays);

        // Sync the feature flags (repoAccessCheck etc.).
        agentFeaturesRef.set(bundle.features);
      } catch (err) {
        if (
          (err as { statusCode?: number }).statusCode === 404 &&
          !configNotFoundLogged
        ) {
          console.log(
            "[config-sync] no config bundle found — skipping env sync",
          );
          configNotFoundLogged = true;
          return false;
        }
        console.error(
          "[config-sync] failed to fetch config bundle:",
          errorMessage(err),
        );
        return false;
      }

      // A tick still in flight at shutdown starts nothing (and clones nothing).
      if (runGate.isClosed()) return false;

      // SLK-1.1: retry Slack startup on every successful tick — a no-op unless
      // credentials are newly complete against live process.env AND Bolt
      // hasn't already started (see startSlackIfPossible's own guards). Kept
      // in its own try/catch, separate from the fetch/env-sync try above, so a
      // Bolt start failure (e.g. a bad token that fails Socket Mode auth) is
      // logged distinctly rather than being misreported as a config-bundle
      // fetch failure — and so it can never mask an already-successful env
      // sync that happened earlier in this same tick.
      try {
        if (await startSlackIfPossible(slackStartDeps)) {
          console.log("[config-sync] Slack app started — running");
        }
      } catch (err) {
        console.error("[config-sync] Slack startup failed:", errorMessage(err));
      }

      // ABF-2.1: retry GitHub App auth setup on every successful tick — a
      // no-op unless a synced GitHub App with an id and private key exists
      // AND setup hasn't already activated in this process (it
      // stays inactive — and is retried — while there is no
      // installation pin and no usable in-scope installation) (see startGitHubAuthIfPossible's own
      // guards). Kept in its own try/catch, separate from both the
      // fetch/env-sync try above and the Slack-retry try above, so a GitHub
      // auth start failure is logged distinctly rather than being
      // misreported as either of those, and so it can never mask an
      // already-successful env sync or Slack start earlier in this same tick.
      try {
        if (await startGitHubAuthIfPossible(githubAuthStartDeps)) {
          console.log("[config-sync] GitHub App auth configured — running");
        }
      } catch (err) {
        console.error(
          "[config-sync] GitHub App auth startup failed:",
          errorMessage(err),
        );
      }
      return true;
    }

    mcpProxy = new McpProxySupervisor({
      apiUrl: config.shipwright.apiUrl ?? "",
      agentId,
      apiKey: config.shipwright.apiKey ?? "",
      identity: childIdentity,
      slackBotToken: () => process.env.SLACK_BOT_TOKEN,
      claudeJsonPath: join(process.env.HOME ?? homedir(), ".claude.json"),
      codexConfigPath: process.env.CODEX_HOME
        ? join(process.env.CODEX_HOME, "config.toml")
        : undefined,
    });
    const proxy = mcpProxy;

    // Independent of the bundle fetch: a failed or 404 config tick still
    // starts/refreshes the proxy. Never throws.
    async function syncMcpProxy() {
      if (runGate.isClosed()) return;
      try {
        await proxy.refresh();
      } catch (err) {
        console.error(
          "[mcp-proxy] start/refresh failed (non-fatal, retried next sync):",
          errorMessage(err),
        );
      }
    }

    const brokerOptions = {
      apiUrl: config.shipwright.apiUrl ?? "",
      agentId,
      apiKey: config.shipwright.apiKey ?? "",
    };
    // The broker's gh socket and the gh config the model's (and the runtime's
    // own) gh reads; both outside the workspace, in the agent's home.
    const ghSocketPath = join(agentHome, ".shipwright", "gh-broker", "gh.sock");
    const ghConfigDir = join(agentHome, ".shipwright", "gh-config");
    credentialBroker = new CredentialBrokerSupervisor({
      ...brokerOptions,
      identity: childIdentity,
      port: resolveCredentialBrokerPort(
        process.env.SHIPWRIGHT_CREDENTIAL_BROKER_PORT,
      ),
      ghSocketPath,
      // Checked after the route fetch: no broker start once shutting down.
      shouldRun: async () =>
        (await hasEnabledCredentialRoutes(brokerOptions)) &&
        !runGate.isClosed(),
    });
    const broker = credentialBroker;
    gitHubTokenRouting.broker = broker;

    // Same contract as syncMcpProxy: independent of the bundle fetch, never
    // throws, and a no-op until the agent has credential routes.
    const gitRewriteState: GitRewriteState = { applied: null };
    // The publisher's result this tick. While the broker holds the PAT,
    // sessions get the placeholder unless the agent is known to have no
    // brokered gh or git route (patHiddenFor).
    let patPublished = false;
    async function syncCredentialBroker() {
      if (runGate.isClosed()) return;
      // The broker port read once per tick, after the refresh.
      let port: number | null = null;
      await syncBrokerPatHiding({
        refresh: async () => {
          await broker.refresh();
          // Child envs point at the broker only while it is actually serving.
          // A failed route fetch keeps the previous routing (see
          // refreshChildEnvRouting); only a successful empty list clears it.
          const updated = await refreshChildEnvRouting({
            ...brokerOptions,
            port: broker.port,
            apply: setChildEnvBrokerRouting,
          });
          if (!updated) {
            console.warn(
              "[credential-broker] route list fetch failed; keeping current child-env routing",
            );
          }
          // Re-asserted every sync; with no running broker git is left direct.
          port = broker.port;
          // Fetched also while the broker is not running: a failed lookup is
          // an unknown answer (null), never "no routes", so it cannot hand
          // sessions the PAT.
          const enabled =
            await listEnabledCredentialRoutesOrNull(brokerOptions);
          if (enabled === null) {
            console.warn(
              "[credential-broker] route list fetch failed; keeping current gh/git routing",
            );
            return null;
          }
          const routeOf = (kind: string) =>
            enabled.find((r) => r.kind === kind);
          return {
            ghRouteEnabled: enabled.some((r) => r.kind === "gh"),
            ghRouteName: routeOf("gh")?.name ?? null,
            gitRouteName: routeOf("git")?.name ?? null,
          };
        },
        applyGhRouting: (routeName) =>
          applyGhRouting({
            routeName,
            port,
            configDir: ghConfigDir,
            socketPath: ghSocketPath,
          }),
        applyGitRouting: (routeName) => {
          applyGitBrokerRewrite({
            routeName,
            port,
            state: gitRewriteState,
            runId: process.env.SHIPWRIGHT_AGENT_ID,
            spawnSync: (cmd, args) => {
              const r = Bun.spawnSync([cmd, ...args], {
                stdout: "pipe",
                stderr: "ignore",
              });
              return { status: r.exitCode, stdout: r.stdout.toString() };
            },
          });
          return gitRewriteState.applied !== null;
        },
        isPatPublished: () => patPublished,
        setPatHidden: setChildEnvPatHidden,
        setRouteState: (state) => githubPat.setRouteState(state),
        onError: (err) =>
          console.error(
            "[credential-broker] start/refresh failed (non-fatal, retried next sync):",
            errorMessage(err),
          ),
      });
    }

    async function syncConfigAndProxy() {
      const synced = await syncConfig();
      // After the env sync (the PAT is read from it and the record), before
      // the broker refresh reports which routes it holds a credential for.
      // A PAT the broker no longer holds is unhidden at once; a newly held
      // one is hidden at once unless the agent is known to have no brokered
      // gh or git route.
      patPublished = publishPatToBroker();
      setChildEnvPatHidden(patHiddenFor(patPublished, githubPat.routeState()));
      await syncMcpProxy();
      await syncCredentialBroker();
      // After the proxy and broker, which a nudged run needs. Covers Slack
      // starting on this tick.
      nudgeInterruptedSlackThreads();
      // Only now, with the PAT published and gh/git routing in place, so the
      // first tick never clones before routing is ready.
      if (synced) await syncRepoClones();
    }

    async function syncRepoClones() {
      // Shutdown can begin during the proxy/broker steps that run before this.
      if (runGate.isClosed()) return;
      // RSF-4.1: auto-clone any repo that's newly configured but not yet on
      // disk — reuses computeMissingClones()'s existing skip-if-exists plan
      // (the same planner the manual agent-workspace-pull CLI and hitl.ts
      // already use) against the real repos/ dir. Awaited within this tick
      // (not backgrounded) per explicit product decision — but the `gh`
      // child process itself is spawned asynchronously, so the clone never
      // blocks this process's event loop (and therefore never stalls the
      // health-probe server sharing it).
      // syncClonedRepos() itself catches and logs each repo's clone failure
      // without throwing; this try/catch is defense-in-depth against an
      // unexpected failure in the plan computation itself (e.g. a bad
      // exists() call), so one bad tick's repo-clone step can never prevent
      // the rest of this tick's config sync (or crash the process) — a
      // repo that fails to clone simply stays missing and is retried next
      // tick.
      try {
        await syncClonedRepos(syncConfigCloneDeps);
      } catch (err) {
        console.error(
          "[config-sync] repo clone sync failed (non-fatal):",
          errorMessage(err),
        );
      }
    }

    // Await first sync so ANTHROPIC_API_KEY is set before Slack starts (and
    // the proxy is registered before the first Claude run).
    await syncConfigAndProxy();
    if (runGate.isClosed()) return;
    // A tick installs plugins by spawning `claude plugin …` subprocesses, so
    // one that outlasts the 60s interval must not overlap the next: the
    // overlapping ticks starve each other until the health probe times out.
    const syncConfigTick = singleFlight(syncConfigAndProxy, {
      onSkip: (inFlightMs) =>
        console.warn(
          `[config-sync] tick skipped: the previous sync has been running for ${inFlightMs}ms`,
        ),
    });
    syncTimers.push(setInterval(() => void syncConfigTick(), 60_000));
    console.log("[agent] config sync started (60s interval)");
  }

  // ─── Step 5: reconcile template, then system crons — best-effort ─────────────
  // The template reconcile runs first so its cron/tool/plugin rows are in
  // place; a failure (older admin without the route, or a transient error) is
  // non-fatal and never blocks boot.

  if (runtimeClient && agentId) {
    try {
      await runtimeClient.reconcileTemplate(agentId);
      console.log("[agent] agent template reconciled");
    } catch (err) {
      console.error(
        "[agent] reconcileTemplate failed (non-fatal):",
        errorMessage(err),
      );
    }
    if (runGate.isClosed()) return;
    try {
      await runtimeClient.reconcileSystemCrons(agentId);
      console.log("[agent] system crons reconciled");
    } catch (err) {
      console.error(
        "[agent] reconcileSystemCrons failed (non-fatal):",
        errorMessage(err),
      );
    }
    if (runGate.isClosed()) return;
  }

  // ─── Step 5b: Periodic passes — self-heal stale state ─────────────────────────
  // Deliberately its own interval, independent of syncConfig/syncCrons above and
  // the loop-orchestrator's per-tick candidate collection: these only need to run
  // every 30-60 min, not every minute. Each pass has its own deps (built lazily on
  // first tick so a not-yet-ready workspace/GH auth at boot can't crash agent
  // startup) and its own try/catch (see runPeriodicPasses) so one failing pass
  // never blocks the others.
  //
  // WTR-1.4's reconcileStaleWorktrees — a pure-filesystem sweep that force-removes
  // worktrees/<repo>-<branch> dirs older than cleanup_after_days — is a runtime
  // pass (ARD-3.1): it runs first, before the extension's periodic passes (the
  // coding extension's PR-state/review-state/claim-invariant/census passes). The
  // passes are independent, so the reaper moving ahead of them is the one
  // pass-order change in this refactor.
  if (runtimeClient && agentId) {
    let worktreeReaperDeps:
      | ReturnType<typeof buildWorktreeReaperDeps>
      | undefined;

    const runtimePasses = [
      {
        name: "worktree-reaper",
        logPrefix: "[pr-state-reconciler:worktree-reaper]",
        run: async () => {
          worktreeReaperDeps ??= buildWorktreeReaperDeps({
            getScopedRepos: agentReposRef.get,
          });
          await reconcileStaleWorktrees(worktreeReaperDeps);
        },
      },
      {
        name: "tool-cache-cap",
        logPrefix: "[tool-cache-cap]",
        run: async () => {
          await runToolCacheCap({ agentHome });
        },
      },
    ];

    async function runPeriodicTick() {
      await runPeriodicPasses([
        ...runtimePasses,
        ...(extension.periodicPasses ?? []),
      ]);
    }

    const reconcilerIntervalMs = Number(
      process.env.SHIPWRIGHT_PR_STATE_RECONCILER_INTERVAL_MS ?? 45 * 60_000,
    );
    syncTimers.push(
      setInterval(() => void runPeriodicTick(), reconcilerIntervalMs),
    );
    console.log(
      `[agent] PR state reconciler started (${reconcilerIntervalMs}ms interval)`,
    );
  }

  // ─── Step 6: Cron sync loop ───────────────────────────────────────────────────

  if (runtimeClient && agentId) {
    // Run-now requests (COS-42.1): honoured at most once each, in memory.
    // Dispatch kind per job from the latest sync, so run-now takes the same
    // path a scheduled tick would (loop-classified crons go through dispatchLoop).
    let dispatchKinds = new Map<string, "loop" | "generic">();
    const honourRunNow = createRunNowHonourer({
      clock: SystemClock(),
      dispatch: async (req) => {
        // Not run: the request's stamp stays for the next instance.
        if (runGate.isClosed()) return;
        if (dispatchKinds.get(req.jobId) === "loop") {
          if (!extension.dispatchLoop) {
            throw new Error(
              `cron job ${req.jobId} classified as loop but the agent extension has no dispatchLoop`,
            );
          }
          // dispatchLoop creates no run-now run of its own, so record one here:
          // creating it clears the stamp and flips the audit row to honoured.
          const reporter = cronRunReporter ?? new NoopCronRunReporter();
          const startedAt = SystemClock().now();
          const runId = await reporter.createRun(
            req.jobId,
            startedAt,
            undefined,
            undefined,
            undefined,
            req.commandVariant,
          );
          let outcome: "completed" | "failed" = "completed";
          try {
            await extension.dispatchLoop(req.jobId);
          } catch (err) {
            outcome = "failed";
            throw err;
          } finally {
            await reporter
              .completeRun(req.jobId, runId, SystemClock().now(), outcome)
              .catch(() => {});
          }
          return;
        }
        await handleCronRequest(req, cronDeps);
      },
      onError: (jobId, err) =>
        reportCronFailure(jobId, err, {
          cronRunReporter: cronRunReporter ?? new NoopCronRunReporter(),
          sentryClient: process.env.SENTRY_DSN ? Sentry : undefined,
          clock: SystemClock(),
        }),
    });

    async function syncCrons() {
      if (!runtimeClient || !agentId) return;
      let jobs: Awaited<ReturnType<typeof runtimeClient.listAgentCronJobs>>;
      try {
        jobs = await runtimeClient.listAgentCronJobs(agentId);
      } catch (err) {
        console.error(
          "[cron-sync] failed to fetch cron jobs:",
          errorMessage(err),
        );
        return;
      }
      // Shutdown began during the fetch: schedule nothing.
      if (runGate.isClosed()) return;

      // Hand the extension the fresh job list (every tick, regardless of whether
      // any job gets (re)scheduled below — the coding extension keeps its live
      // loop jobs ref current this way), then classify this agent's own job
      // list: which jobs get an independent schedule, and with which dispatch
      // kind (loop vs. generic). See planCronSchedule in agent-extension.ts and
      // the coding extension's loop-cron-classifier.ts for the full decision.
      const scheduled = planCronSchedule(extension, jobs);
      const desired = new Set(scheduled.map((entry) => entry.job.id));
      dispatchKinds = new Map(
        scheduled.map((entry) => [entry.job.id, entry.dispatch]),
      );

      // Fire-and-forget: a run can take minutes and must not hold up the sync.
      // Only scheduled (enabled) jobs: a manually disabled cron is not run.
      void honourRunNow(jobs.filter((job) => desired.has(job.id)));

      // Unschedule removed/disabled jobs, schedule new ones, and reschedule any
      // job whose schedule, prompt, channel, user, silent, preCheck or dispatch
      // kind changed since the last tick.
      reconcileCronTasks(cronTasks, scheduled, (job, dispatch) => {
        const id = job.id;
        const fire = async () => {
          console.log(`[cron] firing job ${id}`);
          try {
            if (dispatch === "loop") {
              if (!extension.dispatchLoop) {
                throw new Error(
                  `cron job ${id} classified as loop but the agent extension has no dispatchLoop`,
                );
              }
              await extension.dispatchLoop(id);
            } else {
              await handleCronRequest(
                {
                  jobId: id,
                  prompt: job.prompt,
                  channel: job.channel ?? undefined,
                  user: job.user ?? undefined,
                  silent: job.silent,
                  preCheck: job.preCheck ?? undefined,
                },
                cronDeps,
              );
            }
          } catch (err) {
            await reportCronFailure(id, err, {
              cronRunReporter: cronRunReporter ?? new NoopCronRunReporter(),
              sentryClient: process.env.SENTRY_DSN ? Sentry : undefined,
              clock: SystemClock(),
            });
          }
        };
        return nodeCron.schedule(job.schedule, async () => {
          if (runGate.isClosed()) return;
          await runUnlessPaused({ jobId: id, dispatch }, fire);
        });
      });
    }

    void syncCrons();
    syncTimers.push(setInterval(() => void syncCrons(), 60_000));
    console.log("[agent] cron sync started (60s interval)");
  }

  // ─── Step 6b: Chat poll loop ──────────────────────────────────────────────────
  // Start when both SHIPWRIGHT_CHAT_SERVICE_URL and SHIPWRIGHT_CHAT_SERVICE_TOKEN
  // are set. Uses a separate session store (chat-sessions.json) for per-thread
  // Claude session continuity across restarts.

  if (config.chat.serviceUrl && config.chat.serviceToken) {
    const chatSessions = createFileSessionStore(config.paths.chatSessions);
    const chatRunner = runGate.guard(
      createDispatchingRunner({
        runners: createWatchedRunners(chatSessions),
      }),
    );
    const chatClient = new HttpChatServiceClient({
      baseUrl: config.chat.serviceUrl,
      token: config.chat.serviceToken,
    });
    chatPoller = createChatPoller({
      client: chatClient,
      runner: chatRunner,
      intervalMs: config.chat.pollIntervalMs ?? 5_000,
      maxConcurrentReplies: config.chat.maxConcurrentReplies,
      workspaceDir: config.paths.workspace,
      transcribeAudioFn: transcribeAudio,
      synthesizeSpeechFn: synthesizeSpeech,
      voiceConfig: config.voice,
    });
    chatPoller.start();
    console.log(
      `[agent] chat poll loop started (${config.chat.pollIntervalMs ?? 5_000}ms interval)`,
    );
  }

  // ─── Step 7: Slack Bolt Socket Mode (only when credentials present) ───────────
  // Bolt's Socket Mode throws "Must provide an App-Level Token" if constructed
  // without an appToken, so the agent runs Slack ONLY when both tokens are present.
  // Absent creds → offline mode: skip Slack, keep health green, interact via the chat UI.
  //
  // SLK-1.1: startSlackIfPossible() (slack-startup.ts) is the single shared
  // start path — attempted here AND again from inside syncConfig()'s success
  // branch (Step 4, above — slackStartDeps is built earlier in this file so
  // both call sites can share it). In the common case where credentials are
  // already present at boot, Step 4's `await syncConfig()` (which runs before
  // this point) already starts Slack, making this call a no-op; this call site
  // exists so a config-bundle fetch that 404s or errors on the very first tick
  // doesn't prevent Slack from starting when creds are already in the process
  // env at boot. Every later syncConfig() tick is what retries the start for
  // credentials that arrive after boot (the SLK-1.1 fix). Its own
  // start-in-flight guard makes overlapping call sites racing safe; its own
  // isAppStarted() check makes an already-successful start here a permanent
  // no-op for every later attempt.

  if (await startSlackIfPossible(slackStartDeps)) {
    console.log("[agent] Slack app started — running");
  } else if (!hasSlackCredentials(buildSlackAppConfig())) {
    console.warn(
      "[agent] Slack credentials absent (need SLACK_BOT_TOKEN + SLACK_APP_TOKEN) — " +
        "skipping Slack startup. Offline mode: use the admin chat UI (/admin/chat) to interact.",
    );
  }

  // Covers Slack starting here, with no config sync to do it.
  nudgeInterruptedSlackThreads();

  // Once, after the proxy and broker that resumed work may need.
  if (!runGate.isClosed()) {
    void recovery.recover(extension.recoverySources ?? []);
  }

  // ─── Step 8: Ready ────────────────────────────────────────────────────────────

  if (runGate.isClosed()) return;
  console.log("[agent] ready");
}
