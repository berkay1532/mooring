import { execSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CARD, DIRECTORY } from "./helpers.js";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const bin = path.join(packageRoot, "dist", "index.js");

let fixture: Server;
let home: string;
let env: Record<string, string>;
let client: Client;
let stderr = "";

beforeAll(async () => {
  // Always, so a stale `dist` is never what gets tested.
  execSync("npm run build", { cwd: packageRoot, stdio: "pipe" });
  // Stands in for the app and, so no test reaches the network, for the RPC (which it is not: reads fail).
  fixture = createServer((req, res) => {
    const found = req.url?.startsWith("/api/directory");
    res.writeHead(found ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(found ? DIRECTORY : {}));
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  home = mkdtempSync(path.join(os.tmpdir(), "mooring-mcp-"));
  env = { MOORING_CARD: CARD, MOORING_HOME: home, MOORING_APP_URL: origin, MOORING_RPC_URL: `${origin}/rpc` };

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin],
    env,
    cwd: home,
    stderr: "pipe",
  });
  transport.stderr!.on("data", (chunk) => (stderr += chunk));
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(transport);
}, 120_000);

// Each test judges only what the server wrote while it ran.
beforeEach(() => {
  stderr = "";
});

afterAll(async () => {
  await client?.close();
  if (fixture) await new Promise((resolve) => fixture.close(resolve));
  if (home) rmSync(home, { recursive: true, force: true });
});

describe("mooring-mcp over stdio", () => {
  it("lists the four tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["list_services", "card_status", "pay", "explain_denial"]);
  });

  it("explains a denial", async () => {
    const result = await client.callTool({ name: "explain_denial", arguments: { code: "over_budget" } });
    expect(result.structuredContent).toMatchObject({ ok: true, code: "over_budget" });
  });

  it("lists services from the app", async () => {
    const result = await client.callTool({ name: "list_services", arguments: {} });
    expect(result.structuredContent).toMatchObject({ ok: true, services: [{ host: "api.mooring.live" }, {}] });
  });

  it("refuses to pay without the agent secret", async () => {
    const result = await client.callTool({ name: "pay", arguments: { url: "https://api.example.com/x" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, error: "config" });
    expect(stderr).toBe("");
  });

  // The SDK client skips lines that are not JSON, so this reads the raw stream.
  it("writes nothing but JSON-RPC to stdout", async () => {
    const server = spawn(process.execPath, [bin], { env, cwd: home, stdio: ["pipe", "pipe", "ignore"] });
    const send = (message: object) => server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    let stdout = "";
    const answered = new Promise<void>((resolve, reject) => {
      server.stdout.on("data", (chunk) => {
        stdout += chunk;
        if (/"id":2[,}].*\n|\n.*"id":2[,}]/.test(stdout) && stdout.endsWith("\n")) resolve();
      });
      server.on("exit", (code) => reject(new Error(`server exited with ${code}`)));
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Below the test's own timeout, so `finally` still runs and the child is never orphaned.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within 15 s: ${stdout}`)), 15_000);
    });
    try {
      send({
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0.0.0" } },
      });
      send({ method: "notifications/initialized" });
      send({ id: 2, method: "tools/call", params: { name: "list_services", arguments: {} } });
      await Promise.race([answered, deadline]);
    } finally {
      clearTimeout(timer);
      server.kill();
    }
    const messages = stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { jsonrpc?: string; id?: number });
    for (const message of messages) expect(message).toMatchObject({ jsonrpc: "2.0" });
    expect(messages.map((m) => m.id)).toEqual(expect.arrayContaining([1, 2]));
  }, 20_000);

  it("exits 1 on a bad configuration, with nothing on stdout", () => {
    const run = spawnSync(process.execPath, [bin], {
      env: { ...env, MOORING_CARD: "bad" },
      cwd: home,
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("MOORING_CARD");
    expect(run.stdout).toBe("");
  });
});
