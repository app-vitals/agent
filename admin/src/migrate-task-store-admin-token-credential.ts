/**
 * admin/src/migrate-task-store-admin-token-credential.ts
 *
 * Operator CLI: copies each agent's SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN from the
 * env bundle (AgentEnv) into the runtime-only credential record
 * (AgentRuntimeCredential), without rotating it. It is the generic migration
 * (migrate-slack-runtime-credentials.ts) run for this one name, so the modes,
 * exit codes and the never-print-a-value rule are the same:
 *
 *   bun admin/src/migrate-task-store-admin-token-credential.ts                       # dry run (default)
 *   bun admin/src/migrate-task-store-admin-token-credential.ts --apply               # copy into the record
 *   bun admin/src/migrate-task-store-admin-token-credential.ts --verify              # check the copy
 *   bun admin/src/migrate-task-store-admin-token-credential.ts --clear-bundle        # preview clearing bundle copies
 *   bun admin/src/migrate-task-store-admin-token-credential.ts --clear-bundle --apply  # delete bundle copies the record holds
 *   bun admin/src/migrate-task-store-admin-token-credential.ts --rollback --apply --confirm-image-rollback  # after an image rollback: restore the bundle, drop the record rows
 *
 * Usage is in docs/encryption-at-rest.md.
 */

import { TASK_STORE_ADMIN_TOKEN_CREDENTIAL_NAMES } from "./agent-runtime-credentials.ts";
import {
  runSlackMigrationCli,
  SLACK_MIGRATION_USAGE,
  type SlackMigrationCliDeps,
} from "./migrate-slack-runtime-credentials.ts";

/** Usage text: the shared usage with this tool's name and credential. */
export const TASK_STORE_ADMIN_TOKEN_MIGRATION_USAGE: string =
  SLACK_MIGRATION_USAGE.replaceAll(
    "migrate-slack-runtime-credentials",
    "migrate-task-store-admin-token-credential",
  )
    .replace(
      "Copy Slack tokens from",
      "Copy the task-store admin token (SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN) from",
    )
    .replace("Tokens (SLACK_BOT_TOKEN, SLACK_APP_TOKEN) are", "The token is");

/** Runs the shared migration CLI for the task-store admin token. */
export function runTaskStoreAdminTokenMigrationCli(
  argv: string[],
  deps: SlackMigrationCliDeps = {},
): Promise<number> {
  return runSlackMigrationCli(argv, {
    ...deps,
    names: TASK_STORE_ADMIN_TOKEN_CREDENTIAL_NAMES,
    usage: TASK_STORE_ADMIN_TOKEN_MIGRATION_USAGE,
  });
}

if (import.meta.main) {
  runTaskStoreAdminTokenMigrationCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => {
      console.error("[migrate-task-store-admin-token-credential] failed");
      process.exit(3);
    },
  );
}
