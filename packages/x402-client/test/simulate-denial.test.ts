import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair, rpc } from "@stellar/stellar-sdk";
import { Challenge } from "mppx";
import { CardPolicyDenied } from "../src/denial.js";
import { MemoryGuard } from "../src/guard/memory.js";
import { chargeMethod } from "../src/mpp/schema.js";
import type { Receipt } from "../src/receipts.js";
import { TOKEN, cardRejection, stubCardTransferRpc } from "./fixtures/assembled.js";
import fixture from "./fixtures/refusal-sim.json" with { type: "json" };

/*
 * `refusal-sim.json` is a testnet capture (2026-12-22): this card refusing
 * 0.3 USDC, over its per-transaction cap. The error text names no card and no
 * code; both are only in the diagnostic events.
 */
const CARD = "CBI3L3KLF63F2I72ZGHVC766JZCDPBCTLQVLP7X36G5MB3DVD62CV7RY";
const MERCHANT = "GAW3KSJBGKNWH4LMUQRXBCSAUL4YUAF4LEHMONMDXFBMA3I524NXLOIG";
const AMOUNT = "3000000";
const URL_ = "https://api.test/quote";
const agent = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));

// The pre-check passes, so the refusal is first seen in the enforcing simulation.
vi.mock("../src/card.js", () => ({
  readCardInfo: vi.fn(async () => ({
    owner: "G",
    signer: new Uint8Array(32),
    token: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    label: "agent",
    policy: {
      period_amount: 1_000_000_000n,
      period_duration: 86_400n,
      max_per_tx: 100_000_000n,
      expiry: 4_000_000_000n,
    },
    state: 0,
    period: { start: 0n, spent: 0n },
    remaining: 1_000_000_000n,
    balance: 500_000_000n,
    allow_count: 1,
  })),
  readMerchants: vi.fn(async () => ["GAW3KSJBGKNWH4LMUQRXBCSAUL4YUAF4LEHMONMDXFBMA3I524NXLOIG"]),
}));

const { pay } = await import("../src/pay.js");

const x402Terms = {
  x402Version: 2,
  resource: { url: URL_ },
  accepts: [
    {
      scheme: "exact",
      network: "stellar:testnet",
      asset: TOKEN,
      amount: AMOUNT,
      payTo: MERCHANT,
      maxTimeoutSeconds: 60,
      extra: { areFeesSponsored: true },
    },
  ],
};

const challenges = {
  x402: () =>
    new Response(JSON.stringify(x402Terms), {
      status: 402,
      headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(x402Terms)).toString("base64") },
    }),
  mpp: () =>
    new Response(null, {
      status: 402,
      headers: {
        "WWW-Authenticate": Challenge.serialize(
          Challenge.fromMethod(chargeMethod, {
            secretKey: "test",
            realm: "api.mooring.live",
            request: {
              amount: AMOUNT,
              currency: TOKEN,
              recipient: MERCHANT,
              methodDetails: { network: "stellar:testnet", credentialTypes: ["transaction"] },
            },
          }),
        ),
      },
    }),
};

/** One payment whose enforcing simulation fails with `enforcing`. */
async function attempt(
  protocol: keyof typeof challenges,
  enforcing: { enforcingError: string; enforcingEvents?: string[] },
) {
  stubCardTransferRpc(enforcing);
  vi.spyOn(rpc.Server.prototype, "getLatestLedger").mockResolvedValue({ sequence: 1000 } as never);
  const guard = new MemoryGuard({ dailyCap: "5000000" });
  const onDenial = vi.fn();
  const receipts: Receipt[] = [];
  const fetch = vi.fn(async () => challenges[protocol]());
  const err = await pay(`${URL_}?q=1`, undefined, {
    card: CARD,
    agent,
    network: "stellar:testnet",
    fetch,
    guard,
    onDenial,
    onReceipt: (r) => receipts.push(r),
  }).catch((e: unknown) => e);
  return { err, onDenial, receipts, fetch, snapshot: await guard.snapshot(CARD) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(["x402", "mpp"] as const)("a card refusal in the enforcing simulation (%s)", (protocol) => {
  it("is a typed denial read from the simulation's events", async () => {
    const { err, onDenial, receipts, fetch, snapshot } = await attempt(protocol, {
      enforcingError: fixture.error,
      enforcingEvents: fixture.eventsXdr,
    });

    expect(err).toBeInstanceOf(CardPolicyDenied);
    expect(err).toMatchObject({
      reason: "over_per_tx_cap",
      stage: "simulate",
      contractError: 7,
      card: CARD,
      merchant: { payTo: MERCHANT, amount: AMOUNT, network: "stellar:testnet", url: URL_ },
    });
    expect(onDenial).toHaveBeenCalledTimes(1);
    expect(onDenial).toHaveBeenCalledWith(err);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ status: "denied", reason: "over_per_tx_cap", protocol, amount: AMOUNT });
    // The reservation is released and nothing was sent to the seller.
    expect(snapshot).toMatchObject({ reserved: "0", daily: "0" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("falls back to the error text when no event names the card", async () => {
    const { err, onDenial } = await attempt(protocol, {
      enforcingError: cardRejection(8, CARD),
      enforcingEvents: fixture.eventsXdr.slice(0, 1),
    });
    expect(err).toMatchObject({ name: "CardPolicyDenied", reason: "over_budget", stage: "simulate" });
    expect(onDenial).toHaveBeenCalledTimes(1);
  });

  it("stays a plain failure when neither the events nor the text name the card", async () => {
    const { err, onDenial, receipts, snapshot } = await attempt(protocol, { enforcingError: fixture.error });
    expect(err).not.toBeInstanceOf(CardPolicyDenied);
    expect(onDenial).not.toHaveBeenCalled();
    expect(receipts[0]).toMatchObject({ status: "failed" });
    expect(snapshot.reserved).toBe("0");
  });
});
