/**
 * admin/src/agent-tools-token.ts
 * Mints a tools-kind AgentToken per agent and stores the raw value, encrypted,
 * in the runtime-only credential record as SHIPWRIGHT_AGENT_TOOLS_API_KEY
 * (agent-runtime-credentials.ts). A new agent never has it in its env bundle.
 * Without a record service (tests, older wiring) it goes to the env bundle as
 * a secret, as before.
 *
 * The stored value is read record first, env bundle second: an agent created
 * before the record keeps its bundle token (no rotation) until the migration
 * script copies it (migrate-tools-token-credential.ts).
 *
 * Unlike Slack connect, there is no bundle copy alongside the record write: a
 * runtime must read the record (runtime/runtime-credentials.ts lays every
 * record name over its env) before this admin is deployed. See the rollout
 * note in docs/encryption-at-rest.md.
 *
 * Idempotent: a stored value that still validates as a tools-kind token for
 * the agent means nothing to do. A missing value, a revoked token, or a value
 * that is not this agent's tools token is repaired by minting a new one into
 * the record (rotation). A stored value that cannot be decrypted is not
 * repaired: the read error propagates so a wrong encryption key never silently
 * overwrites every agent's token. The raw token is never logged.
 */

import { SECRET_ENV_VARS } from "@app-vitals/agent-lib/secret-env-vars";
import type { AgentEnvService } from "./agent-envs.ts";
import type { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import type { AgentTokenService } from "./agent-tokens.ts";

export const TOOLS_TOKEN_ENV_KEY: string = "SHIPWRIGHT_AGENT_TOOLS_API_KEY";

export type EnsureToolsTokenResult = "created" | "unchanged";

export interface EnsureAllToolsTokensResult {
  created: string[];
  unchanged: string[];
  failed: Array<{ agentId: string; error: string }>;
}

export interface ToolsTokenEnsurer {
  ensureToolsToken(agentId: string): Promise<EnsureToolsTokenResult>;
}

export class AgentToolsTokenService implements ToolsTokenEnsurer {
  constructor(
    private tokens: Pick<AgentTokenService, "create" | "validate">,
    private envs: Pick<AgentEnvService, "patch" | "getValue">,
    private logger: Pick<Console, "error"> = console,
    private records?: Pick<AgentRuntimeCredentialService, "resolve" | "set">,
  ) {}

  /** The stored token: the record value first, the env bundle value second. */
  private async storedToken(agentId: string): Promise<string | null> {
    if (this.records) {
      const fromRecord = (await this.records.resolve(agentId))[
        TOOLS_TOKEN_ENV_KEY
      ];
      if (fromRecord) return fromRecord;
    }
    return this.envs.getValue(agentId, TOOLS_TOKEN_ENV_KEY);
  }

  async ensureToolsToken(agentId: string): Promise<EnsureToolsTokenResult> {
    const stored = await this.storedToken(agentId);
    if (stored) {
      const valid = await this.tokens.validate(stored);
      if (valid && valid.agentId === agentId && valid.kind === "tools") {
        return "unchanged";
      }
    }
    const { rawToken } = await this.tokens.create(
      agentId,
      "tools (auto)",
      "tools",
    );
    if (this.records) {
      await this.records.set(agentId, { [TOOLS_TOKEN_ENV_KEY]: rawToken });
    } else {
      await this.envs.patch(
        agentId,
        { [TOOLS_TOKEN_ENV_KEY]: rawToken },
        new Set(SECRET_ENV_VARS),
      );
    }
    return "created";
  }

  /** Ensure every agent; one agent's failure is logged and never stops the rest. */
  async ensureAll(
    agents: ReadonlyArray<{ id: string }>,
  ): Promise<EnsureAllToolsTokensResult> {
    const result: EnsureAllToolsTokensResult = {
      created: [],
      unchanged: [],
      failed: [],
    };
    for (const { id } of agents) {
      try {
        result[await this.ensureToolsToken(id)].push(id);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `[agent-tools-token] agent ${id}: ensure failed: ${error}`,
        );
        result.failed.push({ agentId: id, error });
      }
    }
    return result;
  }
}
