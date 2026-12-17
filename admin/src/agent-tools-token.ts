/**
 * admin/src/agent-tools-token.ts
 * Mints a tools-kind AgentToken per agent and stores the raw value, encrypted,
 * in the agent's env bundle as SHIPWRIGHT_AGENT_TOOLS_API_KEY (secret).
 *
 * Idempotent: a stored value that still validates as a tools-kind token for
 * the agent means nothing to do. A missing env row, a revoked token, or a
 * value that is not this agent's tools token is repaired by minting a new one.
 * A stored value that cannot be decrypted is not repaired: the read error
 * propagates (getValue logs the failure class) so a wrong encryption key never
 * silently overwrites every agent's token. The raw token is never logged.
 */

import { SECRET_ENV_VARS } from "@app-vitals/agent-lib/secret-env-vars";
import type { AgentEnvService } from "./agent-envs.ts";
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
  ) {}

  async ensureToolsToken(agentId: string): Promise<EnsureToolsTokenResult> {
    const stored = await this.envs.getValue(agentId, TOOLS_TOKEN_ENV_KEY);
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
    await this.envs.patch(
      agentId,
      { [TOOLS_TOKEN_ENV_KEY]: rawToken },
      new Set(SECRET_ENV_VARS),
    );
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
