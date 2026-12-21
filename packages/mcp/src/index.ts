#!/usr/bin/env node
import { createRequire } from "node:module";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { configFromEnv } from "./config.js";
import { createDeps } from "./deps.js";
import { createServer } from "./server.js";
import { createMooringTools } from "./tools.js";

// stdout carries the protocol and nothing else: whatever a dependency logs goes to stderr.
console.log = console.info = console.debug = console.error;

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

async function main(): Promise<void> {
  const tools = createMooringTools(createDeps(configFromEnv(process.env)));
  await createServer(tools, { version }).connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error(`mooring-mcp: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
