/**
 * Stdio MCP server wrapping the Slack Web API, runnable as a stdio backend of
 * the MCP proxy (`bun --preload runtime/mcp-proxy-lockdown.ts <this script>`).
 * The bot token comes from SLACK_BOT_TOKEN (credential env); policy and member
 * filter config come from non-secret env. stdout is protocol only; audit lines
 * go to stderr.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createSlackClient } from "./slack-mcp-client.ts";
import { createSlackPolicy, parseSlackPolicyEnv } from "./slack-mcp-policy.ts";
import { createSlackTools, membershipRefFromEnv } from "./slack-mcp-tools.ts";

const token = process.env.SLACK_BOT_TOKEN;
if (!token) {
  process.stderr.write("slack-mcp: SLACK_BOT_TOKEN is not set\n");
  process.exit(1);
}

const tools = createSlackTools({
  client: createSlackClient({ token }),
  policy: createSlackPolicy({
    config: parseSlackPolicyEnv(process.env),
    now: () => Date.now(),
    audit: (record) =>
      process.stderr.write(
        `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`,
      ),
  }),
  membership: membershipRefFromEnv(process.env),
});

const server = new Server(
  { name: "slack", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.definitions,
}));
server.setRequestHandler(CallToolRequestSchema, async (req) =>
  tools.call(req.params.name, req.params.arguments ?? {}),
);
await server.connect(new StdioServerTransport());
