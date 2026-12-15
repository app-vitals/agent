// Curated public surface: auth. Add exports here only on purpose; see entrypoints.surface.unit.test.ts.
export type { AdminApiKey, AdminAuthEnv } from "../api-auth.ts";
export {
  createAdminAuthMiddleware,
  publicNoAuthMiddleware,
} from "../api-auth.ts";
export type {
  CallerScope,
  CallerScopeResolver,
  TaskStoreViewScope,
} from "../caller-scope.ts";
export {
  memberOnlyCallerScopeResolver,
  resolveMemberRepoScope,
  scopeCanAdministerAgent,
  scopeCanConfigureAgent,
  scopeCanManageAgent,
} from "../caller-scope.ts";
export { BadRequestError, ForbiddenError, NotFoundError } from "../errors.ts";
export { PrincipalLookupService } from "../principal-lookup.ts";
export { makeTokenCrypto } from "../token-crypto.ts";
export type { ToolsTokenPolicyRule } from "../tools-token-policy.ts";
export {
  createToolsTokenGuard,
  toolsTokenDecision,
} from "../tools-token-policy.ts";
