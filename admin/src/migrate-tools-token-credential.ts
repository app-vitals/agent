/**
 * admin/src/migrate-tools-token-credential.ts
 *
 * Operator CLI, one-shot: copies each agent's tools token
 * (SHIPWRIGHT_AGENT_TOOLS_API_KEY) from the env bundle (AgentEnv) into the
 * runtime-only credential record (AgentRuntimeCredential), without rotating
 * it. It is the generic migration (migrate-slack-runtime-credentials.ts) run
 * for this one name, so the modes, exit codes and the never-print-a-value rule
 * are the same:
 *
 *   bun admin/src/migrate-tools-token-credential.ts                         # dry run (default)
 *   bun admin/src/migrate-tools-token-credential.ts --apply                 # copy into the record
 *   bun admin/src/migrate-tools-token-credential.ts --verify                # check the copy
 *   bun admin/src/migrate-tools-token-credential.ts --clear-bundle          # preview clearing bundle copies
 *   bun admin/src/migrate-tools-token-credential.ts --clear-bundle --apply  # delete bundle copies the record holds
 *   bun admin/src/migrate-tools-token-credential.ts --rollback              # preview the rollback
 *   bun admin/src/migrate-tools-token-credential.ts --rollback --apply --confirm-image-rollback  # after an image rollback: restore the bundle, drop the record rows
 *
 * Unlike the credential route migration (migrate-credential-route-sources.ts),
 * which never clears a platform token var, this one may clear the tools token
 * var: `platform:admin`, the credential broker and the child-env mapping read
 * the record only, so a bundle copy is a leftover that is ignored. Admin mints new and
 * rotated tools tokens into the record (agent-tools-token.ts), so an agent
 * created after this change has nothing to copy.
 *
 * Usage is in docs/encryption-at-rest.md.
 */

import { TOOLS_TOKEN_CREDENTIAL_NAMES } from "./agent-runtime-credentials.ts";
import {
  runSlackMigrationCli,
  SLACK_MIGRATION_USAGE,
  type SlackMigrationCliDeps,
} from "./migrate-slack-runtime-credentials.ts";

/** Usage text: the shared usage with this tool's name and credential. */
export const TOOLS_TOKEN_MIGRATION_USAGE: string =
  SLACK_MIGRATION_USAGE.replaceAll(
    "migrate-slack-runtime-credentials",
    "migrate-tools-token-credential",
  )
    .replace(
      "Copy Slack tokens from",
      "Copy the tools token (SHIPWRIGHT_AGENT_TOOLS_API_KEY) from",
    )
    .replace("Tokens (SLACK_BOT_TOKEN, SLACK_APP_TOKEN) are", "The token is");

/** Runs the shared migration CLI for the tools token. */
export function runToolsTokenMigrationCli(
  argv: string[],
  deps: SlackMigrationCliDeps = {},
): Promise<number> {
  return runSlackMigrationCli(argv, {
    ...deps,
    names: TOOLS_TOKEN_CREDENTIAL_NAMES,
    usage: TOOLS_TOKEN_MIGRATION_USAGE,
  });
}

if (import.meta.main) {
  runToolsTokenMigrationCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => {
      console.error("[migrate-tools-token-credential] failed");
      process.exit(3);
    },
  );
}
