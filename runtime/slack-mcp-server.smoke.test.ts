/** Spawns the Slack MCP backend over stdio and checks the tool list. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";

test("tools/list returns all nine Slack tools", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dir, "slack-mcp-server.ts")],
    env: { ...getDefaultEnvironment(), SLACK_BOT_TOKEN: "xoxb-dummy-token" },
    stderr: "pipe",
  });
  const client = new Client({ name: "smoke", version: "1.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "add_reaction",
        "list_channels",
        "lookup_user",
        "open_dm",
        "post_message",
        "read_channel",
        "read_thread",
        "remove_reaction",
        "upload_file",
      ].sort(),
    );
  } finally {
    await client.close();
  }
}, 20_000);
