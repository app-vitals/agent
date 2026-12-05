/**
 * Fixture stdio MCP server for the mcp-proxy connector smoke tests. Offers
 * `pid` (its own pid) and `leak` (echoes the env var named by `name`, to
 * exercise credential redaction).
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "fixture", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: ["pid", "leak"].map((name) => ({
    name,
    inputSchema: { type: "object" as const },
  })),
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === "pid") {
    return { content: [{ type: "text", text: String(process.pid) }] };
  }
  const key = String(req.params.arguments?.name ?? "");
  return { content: [{ type: "text", text: process.env[key] ?? "" }] };
});
await server.connect(new StdioServerTransport());
