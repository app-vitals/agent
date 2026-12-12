/**
 * admin/src/agent-services-preparer.ts
 * Loads the account allowlist, prepares a services document for save and
 * persists it (AENV-2.3). Kept apart from account-allowed-services.ts because
 * it needs the Prisma runtime, which the OpenAPI and UI import graphs must not.
 */

import { Prisma, type PrismaClient } from "../prisma/client/client.ts";
import {
  type AllowlistEntryWithHost,
  type PreparedServices,
  prepareServicesForSave,
} from "./account-allowed-services.ts";
import type { ServicesMap } from "./account-service-allowlist.ts";

export interface AgentServicesPreparerDeps {
  prisma: Pick<PrismaClient, "accountAllowedService" | "agent">;
}

/** Loads the account allowlist and prepares a services document for save. */
export class AgentServicesPreparer {
  constructor(private readonly deps: AgentServicesPreparerDeps) {}

  async prepare(
    accountId: string,
    yamlText: string,
  ): Promise<PreparedServices> {
    const rows = await this.deps.prisma.accountAllowedService.findMany({
      where: { accountId },
      include: { registry: { select: { host: true } } },
    });
    const entries: AllowlistEntryWithHost[] = rows.map((r) => ({
      repository: r.repository,
      tag: r.tag,
      digest: r.digest,
      registryHost: r.registry.host,
      approvedAt: r.approvedAt,
    }));
    return prepareServicesForSave(yamlText, entries);
  }

  /** Persists a prepared services map; null clears it. Returns what was stored. */
  async save(
    agentId: string,
    services: ServicesMap | null,
  ): Promise<ServicesMap | null> {
    await this.deps.prisma.agent.update({
      where: { id: agentId },
      data: { services: services === null ? Prisma.DbNull : services },
    });
    return services;
  }
}
