// Curated public surface: openapi. Add exports here only on purpose; see entrypoints.surface.unit.test.ts.

export { buildPlatformAdminSpec } from "../admin-spec.ts";
export {
  createAdminApiHono,
  cronRunStatsQuerySchema,
  parseAdminApiKeys,
} from "../agents-api.ts";
export type { ModelBreakdownEntry } from "../openapi-schemas.ts";
export {
  AGENT_PHASES,
  AgentIdParamSchema,
  ErrorSchema,
} from "../openapi-schemas.ts";
