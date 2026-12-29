/**
 * admin/src/agent-template-all-types.ts
 * Converts an account's all-types template (specialty null) into its per-type
 * templates. All-types templates can no longer be created; the reconcile
 * still reads one that exists, below the type's own template.
 *
 * Runs on every admin boot, before the template seed. Per account, in one
 * transaction:
 *
 * - Each item is copied, as stored (ciphertext included, never decrypted), to
 *   the template of every agent type that does not set the same kind and key.
 *   The type's own item already won, so it stays. Missing templates are
 *   created. The types are templateTypesForAccount(): every offered type,
 *   plus any type an agent or template of the account names.
 * - Secret attachments follow the same rule per secret. One that no item of
 *   the target template references is kept as attached by hand, or the next
 *   item write would drop it.
 * - The all-types template is then deleted, so a converted item that an owner
 *   later removes does not come back.
 *
 * An agent resolves to the same items and secrets before and after, so no
 * agent is reconciled. An account that cannot be converted without changing
 * what its agents get, or whose conversion fails, keeps its all-types
 * template (still read), is logged, and is tried again on the next boot.
 */

import type { Prisma, PrismaClient } from "../prisma/client/client.ts";
import { TEMPLATE_ITEM_ORDER } from "./agent-template-merge.ts";
import { repoNameCollides } from "./agent-template-repos.ts";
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

/** A conversion that would change what an agent gets. */
class NotConvertible extends Error {}

/** Error class and code only: a Prisma message can quote stored payloads. */
function describeFailure(err: unknown): string {
  if (err instanceof NotConvertible) return err.message;
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error ? err.name : "error";
  return typeof code === "string" ? `${name} (${code})` : name;
}

/**
 * Two repos of the same name share a clone folder, and only the first one
 * listed reaches an agent. All-types repos come first today, so a clash with
 * the type's own repo would resolve the other way after the copy.
 */
function assertRepoOrderKept(
  specialty: string,
  inherited: readonly string[],
  own: readonly string[],
): void {
  for (const repo of inherited) {
    const clash = own.find((o) => o !== repo && repoNameCollides(repo, [o]));
    if (clash !== undefined) {
      throw new NotConvertible(
        `repo ${repo} and repo ${clash} of the ${specialty} template share a clone folder; remove one of them`,
      );
    }
  }
}

const itemId = (item: { kind: string; key: string }): string =>
  `${item.kind}:${item.key}`;
const repoKeys = (items: readonly { kind: string; key: string }[]): string[] =>
  items.filter((i) => i.kind === "repo").map((i) => i.key);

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
        assertRepoOrderKept(specialty, repoKeys(source.items), repoKeys(own));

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
            payload: i.payload as Prisma.InputJsonValue,
            managedBy: i.managedBy,
          })),
        });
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

/** Converts every account's all-types template. Never throws; idempotent. */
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
    logger.error(
      `[template-conversion] could not list all-types templates: ${describeFailure(err)}`,
    );
    return result;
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
        `[template-conversion] account=${accountId} template=${id} not converted, still in use: ${reason}`,
      );
    }
  }
  return result;
}
