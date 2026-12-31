/**
 * Stored credential route literals for tests. The services refuse a new
 * literal, but rows written before that are still served, moved and rolled
 * back, so tests write them straight to the store (a real or a fake Prisma).
 */

import type { Prisma, PrismaClient } from "../prisma/client/client.ts";
import {
  type AgentCredentialRouteView,
  type CreateAgentCredentialRouteInput,
  toAgentCredentialRouteView,
  validateCredentialRouteInput,
} from "./agent-credential-routes.ts";
import {
  sealTemplateItemPayload,
  type TemplateItemPayload,
} from "./agent-template-items.ts";
import type { TokenCrypto } from "./token-crypto.ts";

/** Stores an agent's literal route as an earlier version did. */
export async function storeLiteralRoute(
  prisma: Pick<PrismaClient, "agentCredentialRoute">,
  crypto: TokenCrypto,
  agentId: string,
  input: CreateAgentCredentialRouteInput,
): Promise<AgentCredentialRouteView> {
  const v = validateCredentialRouteInput(input);
  if (v.literal === null) throw new Error("not a literal route");
  const now = new Date();
  const row = await prisma.agentCredentialRoute.create({
    data: {
      agentId,
      name: v.name,
      kind: v.kind,
      upstream: v.upstream,
      sourceKind: "literal",
      sourceRef: null,
      secretApproval: null,
      literalEncrypted: crypto.encrypt(v.literal),
      policy: v.policy as unknown as Prisma.InputJsonValue,
      enabled: v.enabled,
      urlEnvVar: v.urlEnvVar ?? null,
      tokenEnvVar: v.tokenEnvVar ?? null,
      scopes: v.scopes ?? [],
      publicUpstream: v.publicUpstream ?? null,
      createdAt: now,
      updatedAt: now,
    },
  });
  return toAgentCredentialRouteView(row);
}

/** Stores a template's literal route item as an earlier version did. */
export async function storeLiteralRouteItem(
  prisma: Pick<PrismaClient, "agentTemplateItem">,
  crypto: TokenCrypto,
  templateId: string,
  key: string,
  payload: TemplateItemPayload,
): Promise<void> {
  const sealed = sealTemplateItemPayload("credentialRoute", payload, crypto);
  await prisma.agentTemplateItem.upsert({
    where: {
      templateId_kind_key: { templateId, kind: "credentialRoute", key },
    },
    create: { templateId, kind: "credentialRoute", key, payload: sealed },
    update: { payload: sealed },
  });
}

/**
 * Stores the literal route items among `items` on the account's template of
 * `specialty` (created when missing), so a save of those same items passes:
 * only a new literal is refused.
 */
export async function storeTemplateLiteralRoutes(
  prisma: Pick<PrismaClient, "agentTemplate" | "agentTemplateItem">,
  crypto: TokenCrypto,
  scope: { accountId: string; specialty: string },
  items: {
    kind: string;
    key: string;
    payload?: Record<string, unknown>;
  }[],
): Promise<void> {
  const template =
    (await prisma.agentTemplate.findFirst({ where: scope })) ??
    (await prisma.agentTemplate.create({ data: scope }));
  for (const item of items) {
    if (item.kind !== "credentialRoute") continue;
    if (typeof item.payload?.credentialValue !== "string") continue;
    await storeLiteralRouteItem(
      prisma,
      crypto,
      template.id,
      item.key,
      item.payload as TemplateItemPayload,
    );
  }
}
