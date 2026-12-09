#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const { server } = await createServer({ config });
  await server.connect(new StdioServerTransport());
  process.stderr.write("[agent-gateway] ready\n");
}

main().catch((e: unknown) => {
  // Config errors only; they never contain secret values.
  process.stderr.write(`[agent-gateway] fatal: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
