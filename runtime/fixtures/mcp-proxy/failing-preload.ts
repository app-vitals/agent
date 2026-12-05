/** Stand-in lockdown preload that fails the way the real one does. */
process.stderr.write("MCP_PROXY_LOCKDOWN_FAILED\n");
process.exit(78);
