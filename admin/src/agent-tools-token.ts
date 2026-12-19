/**
 * admin/src/agent-tools-token.ts
 * Mints a tools-kind AgentToken per agent and stores the raw value, encrypted,
 * in the runtime-only credential record as SHIPWRIGHT_AGENT_TOOLS_API_KEY
 * (agent-runtime-credentials.ts). A new agent never has it in its env bundle.
 * The stored value is read from the record only: a leftover env bundle copy is
 * ignored (it is cleared with migrate-tools-token-credential.ts), so an agent
 * that never ran the migration gets a fresh token minted into the record.
 *
 * Idempotent: a stored value that still validates as a tools-kind token for
 * the agent means nothing to do. A missing value, a revoked token, or a value
 * that is not this agent's tools token is repaired by minting a new one into
 * the record (rotation). A stored value that cannot be decrypted is not
 * repaired: the read error propagates so a wrong encryption key never silently
 * overwrites every agent's token. The raw token is never logged.
 */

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
    private records: Pick<AgentRuntimeCredentialService, "resolve" | "set">,
    private logger: Pick<Console, "error"> = console,
  ) {}

  /** The stored token: the record value only. */
  private async storedToken(agentId: string): Promise<string | null> {
    return (await this.records.resolve(agentId))[TOOLS_TOKEN_ENV_KEY] || null;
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
    await this.records.set(agentId, { [TOOLS_TOKEN_ENV_KEY]: rawToken });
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
