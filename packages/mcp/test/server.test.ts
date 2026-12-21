import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { GuardDenied, type pay } from "@mooring-live/x402-client";
import { describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server.js";
import { createMooringTools, type ToolDeps } from "../src/tools.js";
import { CARD, MERCHANT, USDC, deps, receipt } from "./helpers.js";

async function connect(over: Partial<ToolDeps> = {}): Promise<Client> {
  const server = createServer(createMooringTools(deps(over)), { version: "0.0.0" });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  // Listing first makes the client validate structured results against the output schemas.
  await client.listTools();
  return client;
}

const settled = vi.fn<typeof pay>(async () => ({
  response: new Response("ok"),
  protocol: "x402",
  settlement: { txHash: "abc123", amount: "10000", payTo: MERCHANT, asset: USDC, network: "stellar:testnet" },
  receipt,
}));

describe("createServer", () => {
  it("returns results that fit the output schemas", async () => {
    const client = await connect({ pay: settled });
    const calls = [
      { name: "list_services", arguments: {} },
      { name: "card_status", arguments: {} },
      { name: "pay", arguments: { url: "https://api.example.com/quote" } },
      { name: "explain_denial", arguments: { code: "not_allowlisted" } },
    ];
    for (const call of calls) {
      const result = await client.callTool(call);
      expect(result.isError, `${call.name}: ${JSON.stringify(result.content)}`).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ ok: true });
      expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent) }]);
    }
  });

  it("returns a refusal as a structured error result", async () => {
    const client = await connect({
      pay: async () => {
        throw new GuardDenied("stopped", { card: CARD, attempted: "0.001" });
      },
    });
    const result = await client.callTool({ name: "pay", arguments: { url: "https://api.example.com/quote" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, denial: { code: "stopped" } });
  });

  it("rejects an out-of-range limit before the tool runs", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = await connect({ fetch });
    const result = await client.callTool({ name: "list_services", arguments: { limit: 101 } });
    expect(result.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("marks which tools only read, and that pay spends", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const annotations = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(annotations).toEqual({
      list_services: { readOnlyHint: true },
      card_status: { readOnlyHint: true },
      pay: { destructiveHint: true, openWorldHint: true },
      explain_denial: { readOnlyHint: true },
    });
  });

  it("tells the agent to compare expiresAt itself", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "card_status")!.description).toContain("expiresAt");
  });
});
