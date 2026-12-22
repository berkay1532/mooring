// @vitest-environment node
import { receiptId, signReceipt, type Receipt } from "@mooring-live/x402-client";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createDenialsHandler, type DenialsHandlerDeps } from "../../lib/alerts/denials";
import { listDenials } from "../../lib/alerts/store";
import { insertCard } from "../../lib/indexer/store";
import type { Denial } from "../../lib/indexer/types";
import { testDb } from "../helpers/pglite";

const CARD = "CBI3L3KLF63F2I72ZGHVC766JZCDPBCTLQVLP7X36G5MB3DVD62CV7RY";
const OTHER_CARD = "CAXB2N4XYXXIUJNOCJVRAHVZJD262GSBIEJRHVW6BD3GY5LGPVDVD2D5";
const UNKNOWN_CARD = "CBOOOQDW4YA7JHDW4ELMKRFUUBJFBOJZGB4IXZJTHSAGUE4TWKJXUH5W";
const OWNER = "GBXKAJETATENTZ2TAYVBYGOCNUWRRJHSIKUC2NPWKYN7ZULYHKJHTGIR";
const PAY_TO = "GBSVTVRQ4AEFRNGH2MIOOWZSAVLZKOKNKI4UAGSMBZSNRP4I3FL3ELYP";
const NOW = Date.parse("2026-12-22T12:00:00.000Z");

const seed1 = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const seed2 = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));

function receipt(over: Partial<Omit<Receipt, "sig">> = {}, key: Keypair = seed1): Receipt {
  return signReceipt(
    {
      v: 1,
      id: receiptId(),
      ts: new Date(NOW).toISOString(),
      protocol: "x402",
      card: CARD,
      agent: key.publicKey(),
      payTo: PAY_TO,
      amount: "10000",
      asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      network: "stellar:testnet",
      url: "https://seller.example/weather",
      status: "denied",
      reason: "over_budget",
      ...over,
    },
    key,
  );
}

const post = (body: unknown, card = CARD) =>
  new Request(`http://app.local/api/cards/${card}/denials`, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
const ctx = (card = CARD) => ({ params: Promise.resolve({ card }) });

describe("alerts/denials handler", () => {
  let db: Awaited<ReturnType<typeof testDb>>;
  let enabled = true;
  let allow = true;
  let signerDown = false;
  let stored: Denial[] = [];
  let deferred: Array<() => Promise<void>> = [];
  let deps: DenialsHandlerDeps;

  beforeAll(async () => {
    db = await testDb();
    await insertCard(db, { card: CARD, owner: OWNER });
    await insertCard(db, { card: OTHER_CARD, owner: OWNER });
    deps = {
      sql: () => db,
      readSigner: async () => {
        if (signerDown) throw new Error("rpc down");
        return seed1.publicKey();
      },
      limiter: { take: () => allow },
      now: () => NOW,
      enabled: () => enabled,
      defer: (fn) => void deferred.push(fn),
      onStored: async (d) => void stored.push(d),
    };
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(() => {
    enabled = true;
    allow = true;
    signerDown = false;
    stored = [];
    deferred = [];
  });

  const send = async (body: unknown, card = CARD) => {
    const res = await createDenialsHandler(deps)(post(body, card), ctx(card));
    return { status: res.status, body: await res.json(), headers: res.headers };
  };

  it("stores a receipt signed by the card's signer once, and runs onStored after the response", async () => {
    const r = receipt();
    const first = await send(r);
    expect(first).toMatchObject({ status: 200, body: { stored: true } });
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(stored).toEqual([]);
    expect(deferred).toHaveLength(1);
    await deferred[0]();
    expect(stored).toEqual([
      { id: r.id, card: CARD, ts: new Date(NOW), payTo: PAY_TO, url: r.url, amount: 10000n, reason: "over_budget", agent: seed1.publicKey() },
    ]);
    expect(await send(r)).toMatchObject({ status: 200, body: { stored: false } });
    expect(deferred).toHaveLength(1);
    expect((await listDenials(db, CARD, { limit: 10 })).map((d) => d.id)).toEqual([r.id]);
  });

  it("403 for another key, a tampered receipt, or a receipt for another card", async () => {
    expect(await send(receipt({}, seed2))).toMatchObject({ status: 403, body: { error: "not_signer" } });
    expect(await send({ ...receipt(), amount: "1" })).toMatchObject({ status: 403, body: { error: "bad_signature" } });
    expect(await send(receipt({ card: OTHER_CARD }))).toMatchObject({ status: 403, body: { error: "wrong_card" } });
  });

  it("400 for anything that is not a denied v1 receipt", async () => {
    const malformed = { status: 400, body: { error: "malformed" } };
    expect(await send("{")).toMatchObject(malformed);
    expect(await send("null")).toMatchObject(malformed);
    expect(await send([receipt()])).toMatchObject(malformed);
    expect(await send(receipt({ status: "settled" }))).toMatchObject(malformed);
    expect(await send(receipt({ v: 2 as 1 }))).toMatchObject(malformed);
    expect(await send(receipt({ amount: "0.5" }))).toMatchObject(malformed);
    expect(await send(receipt({ amount: "9".repeat(31) }))).toMatchObject(malformed);
    expect(await send(receipt({ ts: "yesterday" }))).toMatchObject(malformed);
    expect(await send(receipt({ reason: "a\u0000b" }))).toMatchObject(malformed);
    expect(await send(receipt({ url: `https://seller.example/${"x".repeat(3000)}` }))).toMatchObject(malformed);
    expect(await send({ ...receipt(), payTo: undefined })).toMatchObject(malformed);
  });

  it("422 when ts is more than 10 minutes from now, either way", async () => {
    for (const offset of [-20 * 60_000, 20 * 60_000]) {
      const res = await send(receipt({ ts: new Date(NOW + offset).toISOString() }));
      expect(res).toMatchObject({ status: 422, body: { error: "stale" } });
    }
    expect((await send(receipt({ ts: new Date(NOW - 600_000).toISOString() }))).status).toBe(200);
  });

  it("404 unknown card, 400 invalid card, 503 without a database or chain, 429 when limited", async () => {
    expect(await send(receipt({ card: UNKNOWN_CARD }), UNKNOWN_CARD)).toMatchObject({ status: 404, body: { error: "unknown_card" } });
    expect(await send(receipt(), "xyz")).toMatchObject({ status: 400, body: { error: "invalid_card" } });
    signerDown = true;
    expect(await send(receipt())).toMatchObject({ status: 503, body: { error: "chain_unavailable" } });
    signerDown = false;
    allow = false;
    expect(await send(receipt())).toMatchObject({ status: 429, body: { error: "rate_limited" } });
    enabled = false;
    expect(await send(receipt())).toMatchObject({ status: 503, body: { error: "no_database" } });
  });
});
