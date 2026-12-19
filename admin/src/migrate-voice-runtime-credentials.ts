/**
 * admin/src/migrate-voice-runtime-credentials.ts
 *
 * Operator CLI: copies each agent's Groq and ElevenLabs API keys
 * (GROQ_API_KEY, ELEVENLABS_API_KEY) from the env bundle (AgentEnv) into the
 * runtime-only credential record (AgentRuntimeCredential), without rotating
 * them. ELEVENLABS_VOICE_ID is not a secret and stays in the bundle. Ships in
 * the admin image; usage is in docs/encryption-at-rest.md.
 *
 *   bun admin/src/migrate-voice-runtime-credentials.ts                     # dry run (default)
 *   bun admin/src/migrate-voice-runtime-credentials.ts --apply             # copy into the record
 *   bun admin/src/migrate-voice-runtime-credentials.ts --verify            # check the copy
 *   bun admin/src/migrate-voice-runtime-credentials.ts --clear-bundle      # preview clearing bundle copies
 *   bun admin/src/migrate-voice-runtime-credentials.ts --clear-bundle --apply  # delete bundle copies the record holds
 *   bun admin/src/migrate-voice-runtime-credentials.ts --rollback          # preview the rollback
 *   bun admin/src/migrate-voice-runtime-credentials.ts --rollback --apply --confirm-image-rollback  # after an image rollback: restore the bundle, drop the record rows
 *
 * Same behaviour, exit codes and output rules as the Slack migration (it shares
 * its implementation, migrate-slack-runtime-credentials.ts): counts and agent
 * ids only, never a value.
 */

import { VOICE_RUNTIME_CREDENTIAL_NAMES } from "./agent-runtime-credentials.ts";
import {
  runSlackMigrationCli,
  type SlackMigrationCliDeps,
} from "./migrate-slack-runtime-credentials.ts";

export const VOICE_MIGRATION_USAGE: string = `Copy the voice API keys from the env bundle into the runtime-only credential record.

Usage:
  migrate-voice-runtime-credentials                     dry run (default, writes nothing)
  migrate-voice-runtime-credentials --apply             copy bundle keys missing from the record
  migrate-voice-runtime-credentials --verify            check every bundle key is in the record
  migrate-voice-runtime-credentials --clear-bundle      preview clearing bundle copies the record holds (writes nothing)
  migrate-voice-runtime-credentials --clear-bundle --apply  delete those bundle copies (rollback restores them)
  migrate-voice-runtime-credentials --rollback          preview the rollback (writes nothing)
  migrate-voice-runtime-credentials --rollback --apply --confirm-image-rollback
                                                        restore the bundle from the record, delete the record rows
  --agent ID                                            limit to one agent (any mode)

Keys (GROQ_API_KEY, ELEVENLABS_API_KEY) are copied as they are, never rotated.
ELEVENLABS_VOICE_ID is not a secret and is left in the bundle. --apply leaves
the bundle unchanged and never overwrites a record value that differs from the
bundle (the record is newer). Output carries counts and agent ids only, never a
value.

Rollback order: current runtime and admin images read these keys from the
record only and ignore the bundle, so deleting the record rows leaves them with
nothing. First roll the runtime and admin images back to a release that reads
the bundle, then run --rollback --apply with --confirm-image-rollback (refused
without it).

Writes need a valid SHIPWRIGHT_ENCRYPTION_KEY (64 hex characters).
Reads DATABASE_URL_SHIPWRIGHT_ADMIN. See docs/encryption-at-rest.md.
Exit codes: 0 done, 1 work remains or a check or agent failed,
2 usage error or refused (nothing written), 3 unexpected error.`;

/** Runs the voice key migration CLI; returns the process exit code. */
export function runVoiceMigrationCli(
  argv: string[],
  deps: SlackMigrationCliDeps = {},
): Promise<number> {
  return runSlackMigrationCli(argv, {
    ...deps,
    names: VOICE_RUNTIME_CREDENTIAL_NAMES,
    usage: VOICE_MIGRATION_USAGE,
  });
}

if (import.meta.main) {
  runVoiceMigrationCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => {
      console.error("[migrate-voice-runtime-credentials] failed");
      process.exit(3);
    },
  );
}
