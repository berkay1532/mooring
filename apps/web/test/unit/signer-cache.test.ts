// @vitest-environment node
import { receiptId, signReceipt } from "@mooring-live/x402-client";
import { Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDenialsHandler } from "../../lib/alerts/denials";
import { createSignerCache, type SignerCache } from "../../lib/alerts/signer-cache";
import { listDenials } from "../../lib/alerts/store";
import type { RpcEventLike } from "../../lib/indexer/normalize/rpc";
import { insertCard } from "../../lib/indexer/store";
import { tick } from "../../lib/indexer/tick";
import { testDb } from "../helpers/pglite";

const CARD = "CBI3L3KLF63F2I72ZGHVC766JZCDPBCTLQVLP7X36G5MB3DVD62CV7RY";
const FACTORY = "CBMSK4OSNLBEXTJWNEWX422RPVDEUNFEWADTSPECGBI26ESDYW65AUSE";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const OWNER = "GBXKAJETATENTZ2TAYVBYGOCNUWRRJHSIKUC2NPWKYN7ZULYHKJHTGIR";
const PAY_TO = "GBSVTVRQ4AEFRNGH2MIOOWZSAVLZKOKNKI4UAGSMBZSNRP4I3FL3ELYP";
const oldKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const newKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));

const rotated: RpcEventLike = {
  type: "contract",
  id: "0000000000000000050-0000000000",
  ledger: 50,
  ledgerClosedAt: "2026-12-22T12:00:00Z",
  contractId: CARD,
  txHash: "ab".repeat(32),
  topic: [xdr.ScVal.scvSymbol("signer_changed").toXDR("base64")],
  value: nativeToScVal({ signer: Buffer.from(newKey.rawPublicKey()) }, { type: { signer: ["symbol", null] } }).toXDR("base64"),
};

describe("signer cache", () => {
  let db: Awaited<ReturnType<typeof testDb>>;
  beforeEach(async () => {
    db = await testDb();
    await insertCard(db, { card: CARD, owner: OWNER });
  });
  afterEach(() => db.close());

  /** Reports a fresh denial signed by `key` through a handler that uses `signers`. */
  const reporter = (signers: SignerCache) => {
    const handler = createDenialsHandler({ sql: () => db, readSigner: signers.get, limiter: { take: () => true }, enabled: () => true });
    return async (key: Keypair) => {
      const body = signReceipt(
        {
          v: 1,
          id: receiptId(),
          ts: new Date().toISOString(),
          protocol: "x402",
          card: CARD,
          agent: key.publicKey(),
          payTo: PAY_TO,
          amount: "10000",
          asset: USDC,
          network: "stellar:testnet",
          status: "denied",
          reason: "over_budget",
        },
        key,
      );
      const req = new Request("http://app.local/x", { method: "POST", body: JSON.stringify(body) });
      const res = await handler(req, { params: { card: CARD } });
      return { status: res.status, body: await res.json() };
    };
  };

  it("follows a signer_changed event at once: the old key is refused, the new one stored", async () => {
    let onChain = oldKey.publicKey();
    let reads = 0;
    const signers = createSignerCache({
      read: async () => {
        reads += 1;
        return onChain;
      },
    });
    const report = reporter(signers);

    expect(await report(oldKey)).toEqual({ status: 200, body: { stored: true } });
    onChain = newKey.publicKey();
    // Still cached: no second chain read.
    expect((await report(oldKey)).status).toBe(200);
    expect(reads).toBe(1);

    const r = await tick({
      sql: db,
      rpc: {
        getLedgerBounds: async () => ({ latest: 100, oldest: 1 }),
        getEvents: async () => ({ events: [rotated], cursor: "x", latestLedger: 100, oldestLedger: 1 }),
      },
      factory: FACTORY,
      usdc: USDC,
      onSignerChanged: signers.invalidate,
    });
    expect(r.written).toBe(1);

    expect(await report(oldKey)).toEqual({ status: 403, body: { error: "not_signer" } });
    expect(await report(newKey)).toEqual({ status: 200, body: { stored: true } });
    expect((await listDenials(db, CARD, { limit: 10 })).filter((d) => d.agent === newKey.publicKey())).toHaveLength(1);
  });

  it("re-reads the chain once when the key does not match the cached signer, and stores the new key's report", async () => {
    let onChain = oldKey.publicKey();
    let reads = 0;
    const signers = createSignerCache({
      read: async () => {
        reads += 1;
        return onChain;
      },
    });
    const report = reporter(signers);
    expect((await report(oldKey)).status).toBe(200);
    expect(reads).toBe(1);

    // Rotated on chain; this instance never saw the event.
    onChain = newKey.publicKey();
    expect(await report(newKey)).toEqual({ status: 200, body: { stored: true } });
    expect(reads).toBe(2);
    // The fresh value is cached: a match costs no read.
    expect((await report(newKey)).status).toBe(200);
    expect(reads).toBe(2);
    expect(await listDenials(db, CARD, { limit: 10 })).toHaveLength(3);
  });

  it("403 and no store when both the cache and the chain name another key", async () => {
    let reads = 0;
    const signers = createSignerCache({
      read: async () => {
        reads += 1;
        return oldKey.publicKey();
      },
    });
    const report = reporter(signers);
    // Nothing cached: the first read is already fresh, so there is no second one.
    expect(await report(newKey)).toEqual({ status: 403, body: { error: "not_signer" } });
    expect(reads).toBe(1);
    expect(await report(newKey)).toEqual({ status: 403, body: { error: "not_signer" } });
    expect(reads).toBe(2);
    expect(await listDenials(db, CARD, { limit: 10 })).toEqual([]);
  });

  it("does not cache a read that an invalidation overtook, and expires after the TTL", async () => {
    let t = 0;
    let release: (signer: string) => void = () => {};
    const answers = [new Promise<string>((resolve) => (release = resolve)), Promise.resolve("new"), Promise.resolve("later")];
    const signers = createSignerCache({ read: () => answers.shift()!, ttlMs: 60_000, now: () => t });
    const slow = signers.get(CARD);
    signers.invalidate(CARD);
    release("old");
    expect(await slow).toBe("old");
    expect(await signers.get(CARD)).toBe("new");
    t = 59_999;
    expect(await signers.get(CARD)).toBe("new");
    t = 60_000;
    expect(await signers.get(CARD)).toBe("later");
  });
});
