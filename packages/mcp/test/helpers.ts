import { readFileSync } from "node:fs";
import type { CardInfo, Guard, GuardSnapshot, Receipt } from "@mooring-live/x402-client";
import { resolveNetwork } from "@mooring-live/x402-client";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { vi } from "vitest";
import type { McpConfig } from "../src/config.js";
import type { ToolDeps } from "../src/tools.js";

export const CARD = StrKey.encodeContract(Buffer.alloc(32, 7));
export const AGENT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
export const MERCHANT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
export const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const DIRECTORY = JSON.parse(readFileSync(new URL("./fixtures/directory.json", import.meta.url), "utf8"));

export const config: McpConfig = {
  card: CARD,
  agentSecret: AGENT.secret(),
  network: resolveNetwork({}, {}),
  appUrl: "https://app.example.com",
  stateDir: "/state",
  caps: { dailyCap: "10000000" },
  reportDenials: true,
  allowPubnet: false,
};

export const info: CardInfo = {
  owner: MERCHANT,
  signer: new Uint8Array(AGENT.rawPublicKey()),
  token: USDC,
  label: "ops-agent",
  policy: { period_amount: 50_000_000n, period_duration: 86_400n, max_per_tx: 1_000_000n, expiry: 1_800_000_000n },
  state: 0,
  period: { start: 1_798_000_000n, spent: 10_000n },
  remaining: 49_990_000n,
  balance: 120_000_000n,
  allow_count: 1,
};

const snapshot: GuardSnapshot = {
  day: "2026-12-22",
  daily: "0",
  total: "0",
  reserved: "0",
  caps: { dailyCap: "10000000" },
  stopped: false,
};

export const receipt: Receipt = {
  v: 1,
  id: "r1",
  ts: "2026-12-22T00:00:00.000Z",
  protocol: "x402",
  card: CARD,
  agent: AGENT.publicKey(),
  payTo: MERCHANT,
  amount: "10000",
  asset: USDC,
  network: "stellar:testnet",
  status: "settled",
  txHash: "abc123",
  sig: "ab".repeat(64),
};

/** Tool dependencies that touch neither the network nor the disk. */
export function deps(over: Partial<ToolDeps> = {}): ToolDeps {
  return {
    config,
    fetch: vi.fn<typeof fetch>(async () => Response.json(DIRECTORY)),
    readCardInfo: vi.fn(async () => info),
    readMerchants: vi.fn(async () => [MERCHANT]),
    guard: { snapshot: vi.fn(async () => snapshot) } as unknown as Guard,
    readReceipts: vi.fn(() => [receipt]),
    appendReceipt: vi.fn(),
    pay: vi.fn(),
    ...over,
  };
}
