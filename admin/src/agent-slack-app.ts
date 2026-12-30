/**
 * admin/src/agent-slack-app.ts
 * The agent's own Slack app: app id and client id (not secret), client secret
 * and signing secret (encrypted, write-only). Manifest sync, reinstall,
 * deletion and the runtime's signing secret read them from here.
 *
 * Older releases kept these as the env vars named in SLACK_APP_ENV_NAMES.
 * AgentEnvService no longer lists those names and sends writes of them here;
 * moveFromEnv() moves old rows at startup, and until then read() still answers
 * from them. backfillSlackAppIds() fills a missing app id from the bot token.
 * No value of either secret is returned by a read API, logged or put in an
 * error.
 */

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import type { PrismaClient } from "../prisma/client/client.ts";
import type { AgentEnvService } from "./agent-envs.ts";
import type { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { SecretDecryptError, type TokenCrypto } from "./token-crypto.ts";

/** The env var names these details used to be stored under. */
export const SLACK_APP_ENV_NAMES: readonly string[] = [
  "SLACK_APP_ID",
  "SLACK_CLIENT_ID",
  "SLACK_CLIENT_SECRET",
  "SLACK_SIGNING_SECRET",
];

/** Those of SLACK_APP_ENV_NAMES whose value is a secret. */
export const SLACK_APP_SECRET_ENV_NAMES: readonly string[] = [
  "SLACK_CLIENT_SECRET",
  "SLACK_SIGNING_SECRET",
];

/** A Slack app id, as apps.manifest.create and bots.info return it. */
export const SLACK_APP_ID_RE: RegExp = /^A[A-Z0-9]{2,}$/;

export interface SlackAppDetails {
  appId?: string;
  clientId?: string;
  clientSecret?: string;
  signingSecret?: string;
}

/** What operators may see: ids, and whether each secret is stored. */
export interface SlackAppDetailsView {
  appId: string | null;
  clientId: string | null;
  hasClientSecret: boolean;
  hasSigningSecret: boolean;
}

export interface SlackAppMoveResult {
  moved: number;
  failed: number;
}

interface SlackAppField {
  field: keyof SlackAppDetails;
  column:
    | "appId"
    | "clientId"
    | "clientSecretEncrypted"
    | "signingSecretEncrypted";
  envName: string;
  secret: boolean;
}

const FIELDS: readonly SlackAppField[] = [
  {
    field: "appId",
    column: "appId",
    envName: "SLACK_APP_ID",
    secret: false,
  },
  {
    field: "clientId",
    column: "clientId",
    envName: "SLACK_CLIENT_ID",
    secret: false,
  },
  {
    field: "clientSecret",
    column: "clientSecretEncrypted",
    envName: "SLACK_CLIENT_SECRET",
    secret: true,
  },
  {
    field: "signingSecret",
    column: "signingSecretEncrypted",
    envName: "SLACK_SIGNING_SECRET",
    secret: true,
  },
];

/** Whether `key` is one of SLACK_APP_ENV_NAMES. */
export function isSlackAppEnvName(key: string): boolean {
  return SLACK_APP_ENV_NAMES.includes(key);
}

/**
 * Splits an env write into the plain variables and the Slack app details it
 * carries. An empty value clears the detail.
 */
export function splitSlackAppEnv(env: Readonly<Record<string, string>>): {
  rest: Record<string, string>;
  slackApp: SlackAppDetails;
} {
  const rest: Record<string, string> = {};
  const slackApp: SlackAppDetails = {};
  for (const [key, value] of Object.entries(env)) {
    const match = FIELDS.find((f) => f.envName === key);
    if (match) slackApp[match.field] = value;
    else rest[key] = value;
  }
  return { rest, slackApp };
}

/** The detail stored under an env name, or null for any other key. */
export function slackAppFieldForEnvName(
  key: string,
): keyof SlackAppDetails | null {
  return FIELDS.find((f) => f.envName === key)?.field ?? null;
}

function failureDetail(err: unknown): string {
  return err instanceof SecretDecryptError
    ? `class=${err.failureClass}`
    : errorMessage(err);
}

export class AgentSlackAppService {
  constructor(
    private prisma: PrismaClient,
    private crypto: TokenCrypto,
    private clock: Clock = SystemClock(),
  ) {}

  /**
   * The decrypted details, for admin-side use (Slack calls). Each one not
   * stored yet is read from an old env row. Throws SecretDecryptError when a
   * stored value cannot be read.
   */
  async read(agentId: string): Promise<SlackAppDetails> {
    const out: SlackAppDetails = {};
    const row = await this.row(agentId);
    for (const f of FIELDS) {
      const value = await this.readField(agentId, f, row);
      if (value) out[f.field] = value;
    }
    return out;
  }

  /** The signing secret alone, for the runtime. */
  async signingSecret(agentId: string): Promise<string | null> {
    const f = FIELDS.find((x) => x.field === "signingSecret");
    return f ? this.readField(agentId, f, await this.row(agentId)) : null;
  }

  /** The ids and which secrets are stored. Never a secret. */
  async view(agentId: string): Promise<SlackAppDetailsView> {
    const [row, envRows] = await Promise.all([
      this.prisma.agentSlackApp.findUnique({ where: { agentId } }),
      this.prisma.agentEnv.findMany({
        where: {
          agentId,
          enabled: true,
          key: { in: [...SLACK_APP_ENV_NAMES] },
        },
        select: { key: true, value: true },
      }),
    ]);
    const id = (stored: string | null | undefined, envName: string) => {
      if (stored) return stored;
      const old = envRows.find((r) => r.key === envName);
      if (!old) return null;
      try {
        return this.crypto.decrypt(old.value) || null;
      } catch {
        return null;
      }
    };
    const has = (envName: string) => envRows.some((r) => r.key === envName);
    return {
      appId: id(row?.appId, "SLACK_APP_ID"),
      clientId: id(row?.clientId, "SLACK_CLIENT_ID"),
      hasClientSecret:
        Boolean(row?.clientSecretEncrypted) || has("SLACK_CLIENT_SECRET"),
      hasSigningSecret:
        Boolean(row?.signingSecretEncrypted) || has("SLACK_SIGNING_SECRET"),
    };
  }

  /**
   * Stores the given details; an empty string clears one, an absent one is
   * left alone. Old env rows of the written names go with it.
   */
  async save(agentId: string, details: SlackAppDetails): Promise<void> {
    const written = FIELDS.filter((f) => details[f.field] !== undefined);
    if (written.length === 0) return;
    const data: Partial<Record<SlackAppField["column"], string | null>> = {};
    for (const f of written) {
      const value = (details[f.field] ?? "").trim();
      data[f.column] = value
        ? f.secret
          ? this.crypto.encrypt(value)
          : value
        : null;
    }
    const updatedAt = this.clock.now();
    await this.prisma.$transaction([
      this.prisma.agentSlackApp.upsert({
        where: { agentId },
        create: { agentId, ...data, updatedAt },
        update: { ...data, updatedAt },
      }),
      this.prisma.agentEnv.deleteMany({
        where: { agentId, key: { in: written.map((f) => f.envName) } },
      }),
    ]);
  }

  /**
   * Moves every agent's old env rows into the details and removes them. A
   * detail already stored wins over the old row. A row that cannot be read
   * stays where it is. Safe to repeat; never throws for one agent's failure.
   */
  async moveFromEnv(
    logger: Pick<Console, "log" | "error"> = console,
  ): Promise<SlackAppMoveResult> {
    const rows = await this.prisma.agentEnv.findMany({
      where: { enabled: true, key: { in: [...SLACK_APP_ENV_NAMES] } },
      select: { id: true, agentId: true, key: true, value: true },
    });
    const byAgent = new Map<string, typeof rows>();
    for (const row of rows) {
      byAgent.set(row.agentId, [...(byAgent.get(row.agentId) ?? []), row]);
    }

    const result: SlackAppMoveResult = { moved: 0, failed: 0 };
    for (const [agentId, agentRows] of byAgent) {
      try {
        const stored = await this.prisma.agentSlackApp.findUnique({
          where: { agentId },
        });
        const data: Partial<Record<SlackAppField["column"], string>> = {};
        const done: string[] = [];
        for (const row of agentRows) {
          const f = FIELDS.find((x) => x.envName === row.key);
          if (!f) continue;
          if (!stored?.[f.column]) {
            let value: string;
            try {
              value = this.crypto.decrypt(row.value);
            } catch (err) {
              result.failed++;
              logger.error(
                `[slack-app-move] agent ${agentId}: ${row.key} left in place, ${failureDetail(err)}`,
              );
              continue;
            }
            if (value) {
              data[f.column] = f.secret ? this.crypto.encrypt(value) : value;
            }
          }
          done.push(row.id);
        }
        const updatedAt = this.clock.now();
        await this.prisma.$transaction([
          this.prisma.agentSlackApp.upsert({
            where: { agentId },
            create: { agentId, ...data, updatedAt },
            update: data,
          }),
          this.prisma.agentEnv.deleteMany({ where: { id: { in: done } } }),
        ]);
        result.moved += done.length;
      } catch (err) {
        result.failed += agentRows.length;
        logger.error(
          `[slack-app-move] agent ${agentId}: not moved, ${failureDetail(err)}`,
        );
      }
    }
    if (result.moved > 0) {
      logger.log(
        `[slack-app-move] moved ${result.moved} Slack env var(s) into the agents' Slack app details`,
      );
    }
    return result;
  }

  private row(agentId: string) {
    return this.prisma.agentSlackApp.findUnique({ where: { agentId } });
  }

  /** One detail: from the stored row, else from an old env row. */
  private async readField(
    agentId: string,
    f: SlackAppField,
    row: Partial<Record<SlackAppField["column"], string | null>> | null,
  ): Promise<string | null> {
    const stored = row?.[f.column];
    if (stored) return f.secret ? this.crypto.decrypt(stored) : stored;
    const old = await this.prisma.agentEnv.findUnique({
      where: { agentId_key: { agentId, key: f.envName } },
    });
    if (!old?.enabled) return null;
    return this.crypto.decrypt(old.value) || null;
  }
}

// ─── App id backfill ──────────────────────────────────────────────────────────

/** The Slack calls that turn a bot token into its app id. */
export interface SlackAppIdLookupClient {
  authTest(botToken: string): Promise<{ userId: string; botId?: string }>;
  getBotAppId(botToken: string, botId: string): Promise<string>;
}

export interface BackfillSlackAppIdsDeps {
  prisma: PrismaClient;
  slackApps: Pick<AgentSlackAppService, "read" | "save">;
  runtimeCredentials: Pick<AgentRuntimeCredentialService, "resolve">;
  /** Reads an old env copy of the bot token when the record has none. */
  agentEnvs: Pick<AgentEnvService, "getValue">;
  slack: SlackAppIdLookupClient;
  logger: Pick<Console, "log" | "error">;
  /** Error reporting (Sentry), when configured. */
  reporter?: Pick<ErrorCapturingClient, "captureException">;
}

export interface BackfillSlackAppIdsResult {
  stored: number;
  failed: number;
}

/**
 * Stores the app id of every agent that has a bot token (runtime record, else
 * an old env row) but no app id: auth.test gives the bot id, bots.info its app id. A failure is
 * logged and reported per agent and retried at the next startup. Never throws.
 */
export async function backfillSlackAppIds(
  deps: BackfillSlackAppIdsDeps,
): Promise<BackfillSlackAppIdsResult> {
  const result: BackfillSlackAppIdsResult = { stored: 0, failed: 0 };
  const report = (message: string): void => {
    deps.logger.error(message);
    deps.reporter?.captureException(new Error(message));
  };
  let candidates: Set<string>;
  try {
    const rows = await Promise.all([
      deps.prisma.agentRuntimeCredential.findMany({
        where: { name: "SLACK_BOT_TOKEN" },
        select: { agentId: true },
      }),
      deps.prisma.agentEnv.findMany({
        where: { key: "SLACK_BOT_TOKEN", enabled: true },
        select: { agentId: true },
      }),
    ]);
    candidates = new Set(rows.flat().map((r) => r.agentId));
  } catch (err) {
    report(`[slack-app-backfill] not run: ${errorMessage(err)}`);
    return result;
  }

  for (const agentId of candidates) {
    try {
      if ((await deps.slackApps.read(agentId)).appId) continue;
      const token =
        (await deps.runtimeCredentials.resolve(agentId)).SLACK_BOT_TOKEN ||
        (await deps.agentEnvs.getValue(agentId, "SLACK_BOT_TOKEN"));
      if (!token) continue;
      const { botId } = await deps.slack.authTest(token);
      if (!botId) throw new Error("auth.test returned no bot_id");
      const appId = await deps.slack.getBotAppId(token, botId);
      if (!SLACK_APP_ID_RE.test(appId)) {
        throw new Error("bots.info returned no usable app_id");
      }
      await deps.slackApps.save(agentId, { appId });
      result.stored++;
    } catch (err) {
      result.failed++;
      report(
        `[slack-app-backfill] agent ${agentId}: could not look up the Slack app id, ${failureDetail(err)}`,
      );
    }
  }
  if (result.stored > 0) {
    deps.logger.log(
      `[slack-app-backfill] stored the Slack app id of ${result.stored} agent(s)`,
    );
  }
  return result;
}
