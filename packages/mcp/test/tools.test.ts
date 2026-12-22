import { readFileSync } from "node:fs";
import type { CardInfo, Guard, GuardSnapshot, Receipt } from "@mooring-live/x402-client";
import { resolveNetwork } from "@mooring-live/x402-client";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import type { McpConfig } from "../src/config.js";
import { CardStatusOut, ListServicesOut, createMooringTools, type ToolDeps } from "../src/tools.js";

const CARD = StrKey.encodeContract(Buffer.alloc(32, 7));
const AGENT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const DIRECTORY = JSON.parse(readFileSync(new URL("./fixtures/directory.json", import.meta.url), "utf8"));
const QUOTE_PAY_TO: string = DIRECTORY.items[0].payTo;
const UNLISTED = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();

const config: McpConfig = {
  card: CARD,
  agentSecret: AGENT.secret(),
  network: resolveNetwork({}, {}),
  appUrl: "https://app.example.com",
  stateDir: "/state",
  caps: { dailyCap: "10000000" },
  reportDenials: true,
  allowPubnet: false,
};

const info: CardInfo = {
  owner: UNLISTED,
  signer: new Uint8Array(AGENT.rawPublicKey()),
  token: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  label: "ops-agent",
  policy: { period_amount: 50_000_000n, period_duration: 86_400n, max_per_tx: 1_000_000n, expiry: 1_800_000_000n },
  state: 0,
  period: { start: 1_798_000_000n, spent: 10_000n },
  remaining: 49_990_000n,
  balance: 120_000_000n,
  allow_count: 2,
};

const snapshot: GuardSnapshot = {
  day: "2026-12-22",
  daily: "10000",
  total: "30000",
  reserved: "0",
  caps: { dailyCap: "10000000" },
  stopped: false,
};

function receipt(n: number): Receipt {
  return {
    v: 1,
    id: `r${n}`,
    ts: `2026-12-2${n}T00:00:00.000Z`,
    protocol: "x402",
    card: CARD,
    agent: AGENT.publicKey(),
    payTo: QUOTE_PAY_TO,
    amount: "10000",
    asset: info.token,
    network: "stellar:testnet",
    url: "https://api.mooring.live/quote",
    status: "settled",
    txHash: `tx${n}`,
    sig: "ab".repeat(64),
  };
}

const serveDirectory = (body: unknown = DIRECTORY, status = 200) =>
  vi.fn<typeof fetch>(async () => Response.json(body, { status }));

function deps(over: Partial<ToolDeps> = {}): ToolDeps {
  return {
    config,
    fetch: serveDirectory(),
    readCardInfo: vi.fn(async () => info),
    readMerchants: vi.fn(async () => [QUOTE_PAY_TO, UNLISTED]),
    guard: { snapshot: vi.fn(async () => snapshot) } as unknown as Guard,
    readReceipts: vi.fn(() => [3, 1, 6, 2, 5, 4].map(receipt)),
    appendReceipt: vi.fn(),
    pay: vi.fn(),
    ...over,
  };
}

const down = async (): Promise<never> => {
  throw new TypeError("fetch failed");
};

function data<T>(result: { ok: true; data: T } | { ok: false }): T {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result)}`);
  return result.data;
}

describe("explainDenial", () => {
  const tools = createMooringTools(deps());

  it("explains a code", () => {
    expect(data(tools.explainDenial({ code: "not_allowlisted" }))).toMatchObject({
      code: "not_allowlisted",
      retry: "after_owner_action",
    });
  });

  it("explains free error text", () => {
    expect(data(tools.explainDenial({ text: "pubnet_locked: set the flag" })).code).toBe("pubnet_locked");
  });

  it("says never to retry an unconfirmed payment line from the CLI", () => {
    const text = "payment unconfirmed (tx abcd): the transaction was not observed";
    expect(data(tools.explainDenial({ text }))).toMatchObject({ code: "unconfirmed", retry: "never" });
  });

  it("asks for a code or a text", () => {
    expect(tools.explainDenial({})).toMatchObject({ ok: false, error: "config" });
  });

  it("never echoes the agent secret", () => {
    const result = tools.explainDenial({ text: `boom ${AGENT.secret()}` });
    expect(JSON.stringify(result)).not.toContain(AGENT.secret());
  });
});

describe("listServices", () => {
  it("lists the payable services with prices, allowlist and payability", async () => {
    const fetch = serveDirectory();
    const out = data(await createMooringTools(deps({ fetch })).listServices({}));
    expect(String(fetch.mock.calls[0]![0])).toBe("https://app.example.com/api/directory?network=stellar%3Atestnet");
    expect(out).toEqual({
      services: [
        {
          name: "Mooring example quote",
          url: "https://api.mooring.live/quote",
          host: "api.mooring.live",
          price: "0.001",
          protocol: "x402",
          payTo: QUOTE_PAY_TO,
          kind: "http",
          method: "GET",
          allowed: true,
          source: "mooring",
          payable: true,
        },
        {
          name: "Weather tools",
          url: "https://tools.example.com/mcp",
          host: "tools.example.com",
          price: "0.25",
          protocol: "x402",
          payTo: DIRECTORY.items[1].payTo,
          kind: "mcp",
          allowed: false,
          source: "rail402",
          payable: false,
        },
      ],
    });
    expect(ListServicesOut.parse(out)).toEqual(out);
  });

  it("filters by name, host or tag and limits", async () => {
    const tools = createMooringTools(deps());
    const names = async (args: { query?: string; limit?: number }) =>
      data(await tools.listServices(args)).services.map((s) => s.name);
    expect(await names({ query: "quote" })).toEqual(["Mooring example quote"]);
    expect(await names({ query: "TOOLS.example" })).toEqual(["Weather tools"]);
    expect(await names({ query: "weather" })).toEqual(["Weather tools"]);
    expect(await names({ limit: 1 })).toEqual(["Mooring example quote"]);
  });

  it("says so when the query matches nothing", async () => {
    const out = data(await createMooringTools(deps()).listServices({ query: "nothing-like-this" }));
    expect(out).toEqual({ services: [], note: 'No service matches "nothing-like-this"' });
  });

  it("says so when no directory entry can be read", async () => {
    const fetch = serveDirectory({ ...DIRECTORY, items: [{ title: "a newer shape" }] });
    const out = data(await createMooringTools(deps({ fetch })).listServices({}));
    expect(out).toEqual({ services: [], note: "The directory answered in a shape this version does not understand" });
  });

  it("omits `allowed` when the allowlist cannot be read", async () => {
    const out = data(await createMooringTools(deps({ readMerchants: down })).listServices({}));
    expect(out.services).toHaveLength(2);
    expect(out.services[0]).not.toHaveProperty("allowed");
  });

  it.each([
    ["an unreachable app", vi.fn(down)],
    ["an error status", serveDirectory({ error: "Too many requests." }, 429)],
    ["an unexpected body", serveDirectory({ hello: 1 })],
    ["an empty directory", serveDirectory({ ...DIRECTORY, items: [] })],
  ])("answers %s with no services and a note", async (_name, fetch) => {
    const out = data(await createMooringTools(deps({ fetch })).listServices({}));
    expect(out.services).toEqual([]);
    expect(out.note).toEqual(expect.any(String));
  });
});

describe("cardStatus", () => {
  it("renders the card, the guard and the last five receipts", async () => {
    const d = deps();
    const out = data(await createMooringTools(d).cardStatus());
    expect(out).toMatchObject({
      card: CARD,
      label: "ops-agent",
      network: "stellar:testnet",
      state: "active",
      expiresAt: "2027-01-15T08:00:00.000Z",
      balance: "12",
      period: {
        budget: "5",
        spent: "0.001",
        remaining: "4.999",
        resetsAt: new Date((1_798_000_000 + 86_400) * 1000).toISOString(),
      },
      maxPerTx: "0.1",
      merchants: [{ payTo: QUOTE_PAY_TO, name: "Mooring example quote" }, { payTo: UNLISTED }],
      guard: { stopped: false, dailyCap: "1", dailySpent: "0.001", totalCap: null, totalSpent: "0.003", maxPerTx: null },
      appUrl: "https://app.example.com",
    });
    expect(out.recentReceipts.map((r) => r.id)).toEqual(["r6", "r5", "r4", "r3", "r2"]);
    expect(out.recentReceipts[0]).toEqual({
      id: "r6",
      ts: "2026-12-26T00:00:00.000Z",
      status: "settled",
      amount: "0.001",
      payTo: QUOTE_PAY_TO,
      url: "https://api.mooring.live/quote",
      txHash: "tx6",
    });
    expect(d.readReceipts).toHaveBeenCalledWith("/state", { card: CARD });
    expect(d.readCardInfo).toHaveBeenCalledWith(
      "https://soroban-testnet.stellar.org",
      "Test SDF Network ; September 2015",
      CARD,
    );
    expect(CardStatusOut.parse(out)).toEqual(out);
    expect(JSON.stringify(out)).not.toContain(AGENT.secret());
  });

  it("reads the directory alongside the chain, not after it", async () => {
    const fetch = serveDirectory();
    let asked = 0;
    const readCardInfo = async () => {
      await Promise.resolve();
      asked = fetch.mock.calls.length;
      return info;
    };
    data(await createMooringTools(deps({ fetch, readCardInfo })).cardStatus());
    expect(asked).toBe(1);
  });

  it("names frozen and cancelled cards and merchants without a directory", async () => {
    for (const [state, name] of [[1, "frozen"], [2, "cancelled"]] as const) {
      const tools = createMooringTools(
        deps({
          readCardInfo: async () => ({ ...info, state }),
          fetch: vi.fn(down),
        }),
      );
      const out = data(await tools.cardStatus());
      expect(out.state).toBe(name);
      expect(out.merchants).toEqual([{ payTo: QUOTE_PAY_TO }, { payTo: UNLISTED }]);
    }
  });

  it("reports an RPC failure as a transport error without the RPC URL", async () => {
    const rpcUrl = "https://rpc.example.com/key-123";
    const tools = createMooringTools(
      deps({
        config: { ...config, network: { ...config.network, rpcUrl } },
        readCardInfo: async () => {
          throw new Error(`connect ECONNREFUSED ${rpcUrl}`);
        },
      }),
    );
    const result = await tools.cardStatus();
    expect(result).toMatchObject({ ok: false, error: "transport" });
    expect(JSON.stringify(result)).not.toContain("key-123");
  });

  it("reports unreadable local state as a config error", async () => {
    const tools = createMooringTools(
      deps({
        readReceipts: () => {
          throw new Error("/state/receipts.jsonl:1: malformed receipt line");
        },
      }),
    );
    expect(await tools.cardStatus()).toEqual({
      ok: false,
      error: "config",
      message: "/state/receipts.jsonl:1: malformed receipt line",
    });
  });
});
