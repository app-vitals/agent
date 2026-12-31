/**
 * admin/src/agent-template-all-types.ts
 * Converts an account's all-types template (specialty null) into its per-type
 * templates. Nothing reads an all-types template any more, so a reconcile
 * before the conversion would take its items and secrets away from the agents
 * that have them. Admin boot therefore waits for requireAllTypesConverted()
 * before it starts background work or serves, and stops when it fails.
 *
 * Per account, in one transaction:
 *
 * - Each item is copied, as stored (ciphertext included, never decrypted), to
 *   the template of every agent type that does not set the same kind and key.
 *   The type's own item already won, so it stays. Missing templates are
 *   created. The types are templateTypesForAccount(): every offered type,
 *   plus any type an agent or template of the account names.
 * - All-types items used to be read before the type's own, and of two repos
 *   with the same clone folder an agent gets the first. The copies, and a key
 *   both templates set, get a creation time before the type's other items, in
 *   the all-types order, so every item is still read in the same place.
 * - Secret attachments follow the same rule per secret. One that no item of
 *   the target template references is kept as attached by hand, or the next
 *   item write would drop it.
 * - The all-types template is then deleted, so a converted item that an owner
 *   later removes does not come back.
 *
 * An agent resolves to the same items and secrets as in the release that read
 * the all-types template, so no agent is reconciled. Every template can be
 * converted: only a database error stops one, and it leaves the account as it
 * was.
 */

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import type { Prisma, PrismaClient } from "../prisma/client/client.ts";
import { TEMPLATE_ITEM_ORDER } from "./agent-template-merge.ts";
import { templateSecretRefs } from "./agent-template-secrets.ts";
import {
  MANAGED_ITEMS_LOCK_KEY,
  type TemplateTypeSource,
  templateTypesForAccount,
} from "./agent-templates.ts";
import type { AuditRecorder } from "./audit-recorder.ts";

/** One converted account: counts and names, never values. */
export interface AllTypesConversion {
  accountId: string;
  /** The all-types template, now deleted. */
  templateId: string;
  /** The agent types it was copied to. */
  types: string[];
  /** The types whose template did not exist yet. */
  created: string[];
  /** Items written, over all types. */
  copied: number;
  /** Items not written because the type already sets them, over all types. */
  kept: number;
  /** Secret attachments written, over all types. */
  attachments: number;
}

/** An account whose all-types template stays, and why. */
export interface AllTypesConversionSkip {
  accountId: string;
  templateId: string;
  reason: string;
}

export interface AllTypesConversionResult {
  converted: AllTypesConversion[];
  skipped: AllTypesConversionSkip[];
}

export interface ConvertAllTypesTemplatesDeps {
  prisma: PrismaClient;
  registry: TemplateTypeSource;
  recorder: Pick<AuditRecorder, "record">;
  logger: Pick<Console, "log" | "error">;
}

/** Error class and code only: a Prisma message can quote stored payloads. */
function describeFailure(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error ? err.name : "error";
  return typeof code === "string" ? `${name} (${code})` : name;
}

const itemId = (item: { kind: string; key: string }): string =>
  `${item.kind}:${item.key}`;

interface Converted {
  summary: AllTypesConversion;
  items: { kind: string; key: string }[];
}

/** Converts one account; null when another replica already has. */
async function convertAccount(
  { prisma, registry }: ConvertAllTypesTemplatesDeps,
  accountId: string,
): Promise<Converted | null> {
  return prisma.$transaction(
    async (tx) => {
      // The lock the template seed takes, then every template row (waits out
      // and blocks item writes) and every agent row (a reconcile takes it
      // first, so it never reads templates halfway through a conversion).
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${MANAGED_ITEMS_LOCK_KEY}::bigint)::text`;
      await tx.$queryRaw`SELECT "id" FROM "AgentTemplate" WHERE "accountId" = ${accountId} ORDER BY "id" FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "Agent" WHERE "accountId" = ${accountId} ORDER BY "id" FOR UPDATE`;

      const rows = await tx.agentTemplate.findMany({
        where: { accountId },
        include: {
          items: { orderBy: TEMPLATE_ITEM_ORDER },
          secretAttachments: {
            // An attachment counts only for a secret of the same account.
            where: { secret: { accountId } },
            include: { secret: { select: { name: true } } },
          },
        },
      });
      const source = rows.find((t) => t.specialty === null);
      if (!source) return null;
      const byType = new Map(rows.map((t) => [t.specialty, t]));
      const types =
        source.items.length + source.secretAttachments.length > 0
          ? await templateTypesForAccount(tx, accountId, registry)
          : [];

      const summary: AllTypesConversion = {
        accountId,
        templateId: source.id,
        types,
        created: [],
        copied: 0,
        kept: 0,
        attachments: 0,
      };
      for (const specialty of types) {
        const target = byType.get(specialty);
        const own = target?.items ?? [];
        // One millisecond apart, ending just before the oldest item of both.
        const oldest = Math.min(
          ...[...source.items, ...own].map((i) => i.createdAt.getTime()),
        );
        const readAt = new Map(
          source.items.map((i, n) => [
            itemId(i),
            new Date(oldest - source.items.length + n),
          ]),
        );

        let templateId = target?.id;
        if (templateId === undefined) {
          templateId = (
            await tx.agentTemplate.create({ data: { accountId, specialty } })
          ).id;
          summary.created.push(specialty);
        }
        const set = new Set(own.map(itemId));
        const items = source.items.filter((i) => !set.has(itemId(i)));
        await tx.agentTemplateItem.createMany({
          data: items.map((i) => ({
            templateId,
            kind: i.kind,
            key: i.key,
            // A JSON null cannot be written back; it is read as {}.
            payload: (i.payload ?? {}) as Prisma.InputJsonValue,
            managedBy: i.managedBy,
            createdAt: readAt.get(itemId(i)),
          })),
        });
        for (const i of own) {
          const createdAt = readAt.get(itemId(i));
          if (!createdAt) continue;
          await tx.agentTemplateItem.update({
            where: { id: i.id },
            data: { createdAt, updatedAt: i.updatedAt },
          });
        }
        summary.copied += items.length;
        summary.kept += source.items.length - items.length;

        const referenced = new Set(
          [...own, ...items].flatMap((i) =>
            templateSecretRefs(i.kind, i.payload)
              .filter((ref) => ref.scope === "shared")
              .map((ref) => ref.name),
          ),
        );
        const attached = new Set(
          (target?.secretAttachments ?? []).map((a) => a.secretId),
        );
        const attachments = source.secretAttachments.filter(
          (a) => !attached.has(a.secretId),
        );
        await tx.accountSecretAttachment.createMany({
          data: attachments.map((a) => ({
            secretId: a.secretId,
            templateId,
            delivery: a.delivery,
            managedBy: referenced.has(a.secret.name) ? a.managedBy : null,
          })),
        });
        summary.attachments += attachments.length;
      }
      await tx.agentTemplate.delete({ where: { id: source.id } });
      return {
        summary,
        items: source.items.map(({ kind, key }) => ({ kind, key })),
      };
    },
    { timeout: 30_000, maxWait: 30_000 },
  );
}

/**
 * One pass over every account's all-types template; idempotent. Throws only
 * when the templates cannot be listed; a failing account is in `skipped`.
 */
export async function convertAllTypesTemplates(
  deps: ConvertAllTypesTemplatesDeps,
): Promise<AllTypesConversionResult> {
  const { prisma, recorder, logger } = deps;
  const result: AllTypesConversionResult = { converted: [], skipped: [] };
  let sources: { id: string; accountId: string }[];
  try {
    sources = await prisma.agentTemplate.findMany({
      where: { specialty: null },
      select: { id: true, accountId: true },
      orderBy: { createdAt: "asc" },
    });
  } catch (err) {
    throw new Error(
      `could not list all-types templates: ${describeFailure(err)}`,
    );
  }
  for (const { id, accountId } of sources) {
    try {
      const done = await convertAccount(deps, accountId);
      if (!done) continue;
      const { summary: s, items } = done;
      result.converted.push(s);
      logger.log(
        `[template-conversion] account=${accountId} template=${s.templateId} types=${s.types.join(",") || "none"} created=${s.created.join(",") || "none"} copied=${s.copied} kept=${s.kept} attachments=${s.attachments}`,
      );
      await recorder.record({
        actorKind: "system",
        actorName: "template-conversion",
        actorScope: "system",
        action: "template.convert",
        targetType: "template",
        targetId: s.templateId,
        accountId,
        outcome: "success",
        statusCode: 200,
        ip: "",
        userAgent: "",
        requestId: "boot",
        detail: {
          keys: [...new Set(items.map((i) => i.kind))],
          ids: items.map((i) => i.key),
        },
      });
    } catch (err) {
      const reason = describeFailure(err);
      result.skipped.push({ accountId, templateId: id, reason });
      logger.error(
        `[template-conversion] account=${accountId} template=${id} not converted: ${reason}`,
      );
    }
  }
  return result;
}

export interface RequireAllTypesConvertedDeps
  extends ConvertAllTypesTemplatesDeps {
  /** Waits between attempts; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** Waits before each retry: short, as nothing answers /health meanwhile. */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

/**
 * Converts every all-types template, retrying what fails. Rejects when one is
 * still left: serving would drop what its agents get from it. The error names
 * the accounts and what to do, never a stored value.
 */
export async function requireAllTypesConverted(
  deps: RequireAllTypesConvertedDeps,
): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  let left = "";
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    const delay = RETRY_DELAYS_MS[attempt - 1];
    if (delay !== undefined) await sleep(delay);
    try {
      const { skipped } = await convertAllTypesTemplates(deps);
      if (skipped.length === 0) return;
      left = skipped
        .map(
          (s) =>
            `account=${s.accountId} template=${s.templateId} not converted: ${s.reason}`,
        )
        .join("; ");
    } catch (err) {
      left = errorMessage(err);
      deps.logger.error(`[template-conversion] ${left}`);
    }
  }
  throw new Error(
    `[template-conversion] admin stopped before serving, so that no agent loses settings or secrets: ${left}. Nothing was changed for these accounts. Fix the database error and restart, or run the previous version, which still reads these templates, and move their items to the type templates. See docs/upgrade-secrets-and-connections.md#all-types-templates`,
  );
}
