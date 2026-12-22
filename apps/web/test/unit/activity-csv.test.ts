// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { insertDenial } from "../../lib/alerts/store";
import { activityCsv } from "../../lib/indexer/csv";
import { createIndexerHandlers, type IndexerHandlerDeps } from "../../lib/indexer/handlers";
import { applyEvents, insertCard, listActivity, markTick, setCursor, upsertLabel } from "../../lib/indexer/store";
import type { IndexedEvent } from "../../lib/indexer/types";
import { testDb } from "../helpers/pglite";

const FACTORY = "CBMSK4OSNLBEXTJWNEWX422RPVDEUNFEWADTSPECGBI26ESDYW65AUSE";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const CARD = "CBI3L3KLF63F2I72ZGHVC766JZCDPBCTLQVLP7X36G5MB3DVD62CV7RY";
const OWNER = "GBXKAJETATENTZ2TAYVBYGOCNUWRRJHSIKUC2NPWKYN7ZULYHKJHTGIR";
const PAY_TO = "GBSVTVRQ4AEFRNGH2MIOOWZSAVLZKOKNKI4UAGSMBZSNRP4I3FL3ELYP";
const HEADER = "ts,kind,amount_usdc,counterparty,merchant_name,tx_hash,ledger,details";

const event = (n: number, kind: IndexedEvent["kind"], payload: IndexedEvent["payload"], contract = CARD): IndexedEvent => ({
  eventId: `e${n}`,
  ledger: 10 + n,
  txHash: `tx${n}`,
  ts: `2026-12-22T0${n}:00:00.000Z`,
  contract,
  kind,
  payload,
});

describe("indexer/csv", () => {
  let db: Awaited<ReturnType<typeof testDb>>;
  let deps: IndexerHandlerDeps;
  let allow = true;
  let enabled = true;
  let signedIn: string | null = null;

  beforeAll(async () => {
    db = await testDb();
    await insertCard(db, { card: CARD, owner: OWNER });
    await applyEvents(
      db,
      [
        event(1, "merchant_added", { merchant: PAY_TO }),
        event(2, "transfer", { from: CARD, to: PAY_TO, amount: "10000" }, USDC),
        event(3, "label_changed", { label: 'ops, "night" shift' }),
        event(5, "state_changed", { state: 1, stateName: "frozen" }),
        event(6, "withdrawn", { to: OWNER, amount: "100000000" }),
      ],
      new Set([CARD]),
      FACTORY,
    );
    await upsertLabel(db, { card: CARD, payTo: PAY_TO, name: "seller, inc", url: "https://seller.example/x" });
    await insertDenial(db, {
      id: "d1",
      card: CARD,
      ts: new Date("2026-12-22T04:00:00.000Z"),
      payTo: PAY_TO,
      url: null,
      amount: 25_000_000n,
      reason: '=HYPERLINK("x")\nnext',
      agent: "GAGENT",
    });
    await markTick(db);
    await setCursor(db, { cursor: null, lastLedger: 100 });
    deps = {
      sql: () => db,
      tick: {
        rpc: {
          getLedgerBounds: async () => ({ latest: 100, oldest: 1 }),
          getEvents: async () => ({ events: [], cursor: "x", latestLedger: 100, oldestLedger: 1 }),
        },
        factory: FACTORY,
        usdc: USDC,
      },
      limiter: { take: () => allow },
      resolve: async () => ({ ok: false }) as never,
      readCard: async () => ({ wasmHash: "00", owner: null }),
      cardWasmHash: "11",
      network: "stellar:testnet",
      backfill: { fetchJson: async () => ({}) },
      enabled: () => enabled,
      freshnessMs: 60_000,
      sessionOwner: () => signedIn,
    };
  });
  afterAll(async () => {
    await db.close();
  });

  const onchain = [
    `2026-12-22T01:00:00.000Z,merchant_added,,,,tx1,11,merchant added ${PAY_TO}`,
    `2026-12-22T02:00:00.000Z,payment,0.001,${PAY_TO},"seller, inc",tx2,12,payment to ${PAY_TO}`,
    `2026-12-22T03:00:00.000Z,label_changed,,,,tx3,13,"renamed to ops, ""night"" shift"`,
  ];
  const later = [
    `2026-12-22T05:00:00.000Z,state_changed,,,,tx5,15,frozen`,
    `2026-12-22T06:00:00.000Z,withdrawn,10,${OWNER},,tx6,16,withdrawal to ${OWNER}`,
  ];
  // The reason is agent-supplied, so a leading "=" is defused for spreadsheets.
  const denied = `2026-12-22T04:00:00.000Z,denied,2.5,${PAY_TO},"seller, inc",,,"'=HYPERLINK(""x"")\nnext"`;
  const csv = (rows: string[]) => [HEADER, ...rows].map((r) => `${r}\r\n`).join("");

  it("writes on-chain rows oldest first with RFC 4180 quoting", async () => {
    expect(await activityCsv(db, CARD, { includeDenials: false })).toBe(csv([...onchain, ...later]));
  });

  it("includes denials, in time order, only when asked", async () => {
    expect(await activityCsv(db, CARD, { includeDenials: true })).toBe(csv([...onchain, denied, ...later]));
  });

  it("keeps the newest rows up to max", async () => {
    expect(await activityCsv(db, CARD, { includeDenials: false, max: 2 })).toBe(csv(later));
  });

  it("pages past the 200-row page size", async () => {
    const many = "CAXB2N4XYXXIUJNOCJVRAHVZJD262GSBIEJRHVW6BD3GY5LGPVDVD2D5";
    await insertCard(db, { card: many, owner: OWNER });
    await db.query(
      `insert into payments (event_id, card, direction, counterparty, amount, ledger, tx_hash, ts)
       select 'p' || lpad(i::text, 4, '0'), $1, 'in', $2, i, i, null, timestamptz '2026-01-01' + i * interval '1 second'
         from generate_series(1, 450) i`,
      [many, PAY_TO],
    );
    for (const includeDenials of [false, true]) {
      const lines = (await activityCsv(db, many, { includeDenials })).trimEnd().split("\r\n").slice(1);
      expect(lines.map((l) => Number(l.split(",")[6]))).toEqual(Array.from({ length: 450 }, (_, i) => i + 1));
    }
  });

  it("lists an event stored under both id forms once, in the feed and the CSV", async () => {
    const twice = "CAJPWJBFBM6WMYZBRURA7VW3GKSLMHTHIIZIRFVFKUSAPWX4526YAHCJ";
    await insertCard(db, { card: twice, owner: OWNER });
    const pay = (id: string, tx: string | null, amount: string, ledger = 52) =>
      db.query(
        `insert into payments (event_id, card, direction, counterparty, amount, ledger, tx_hash, ts)
         values ($1, $2, 'out', $3, $4, $5, $6, timestamptz '2026-12-01T00:00:00Z' + $5::int * interval '1 minute')`,
        [id, twice, PAY_TO, amount, ledger, tx],
      );
    const emit = (id: string, kind: string, tx: string | null, payload: object, ledger = 51) =>
      db.query(
        `insert into card_events (event_id, card, kind, ledger, tx_hash, ts, payload)
         values ($1, $2, $3, $4, $5, timestamptz '2026-12-01T00:00:00Z' + $4::int * interval '1 minute', $6)`,
        [id, twice, kind, ledger, tx, JSON.stringify(payload)],
      );
    await emit("0100-0", "created", "t0", { owner: OWNER, card: twice }, 50);
    await emit("se:0101-0", "created", "t0", { owner: OWNER, card: twice }, 50);
    // One transaction adding two merchants: only the first has a second copy.
    await emit("0200-0", "merchant_added", "t1", { merchant: PAY_TO });
    await emit("se:0201-0", "merchant_added", "t1", { merchant: PAY_TO });
    await emit("se:0201-1", "merchant_added", "t1", { merchant: OWNER });
    await pay("0300-0", "t2", "10000");
    await pay("se:0301-0", "t2", "10000");
    // The import's hash is not resolved; the ledger and the terms still match.
    await pay("0400-0", "t3", "20000", 53);
    await pay("se:0401-0", null, "20000", 53);
    // Not copies: another transaction, another amount, two RPC rows alike.
    await pay("se:0501-0", "t5", "10000");
    await pay("se:0301-1", "t2", "30000");
    await pay("0600-0", "t6", "40000", 54);
    await pay("0600-1", "t6", "40000", 54);

    const ids = [
      "0600-1", "0600-0", "0400-0", "se:0501-0", "se:0301-1", "0300-0", "se:0201-1", "0200-0", "0100-0",
    ];
    for (const includeDenials of [false, true]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof listActivity>> = await listActivity(db, twice, { limit: 2, cursor, includeDenials });
        seen.push(...page.items.map((i) => i.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect([...seen].sort()).toEqual([...ids].sort());
      const lines = (await activityCsv(db, twice, { includeDenials })).trimEnd().split("\r\n").slice(1);
      expect(lines).toHaveLength(ids.length);
      expect(lines.filter((l) => l.includes(",created,"))).toHaveLength(1);
    }
    const stored = await db.query<{ n: number }>("select count(*)::int as n from payments where card = $1", [twice]);
    expect(stored[0].n).toBe(8);
  });

  const download = (card = CARD) =>
    createIndexerHandlers(deps).activityCsv(new Request(`http://app.local/api/cards/${card}/activity.csv`), {
      params: Promise.resolve({ card }),
    });

  it("GET activity.csv sends the file headers and denial rows only to the card's owner", async () => {
    for (const who of [null, PAY_TO]) {
      signedIn = who;
      const res = await download();
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(res.headers.get("content-disposition")).toBe('attachment; filename="mooring-CBI3L3KL-activity.csv"');
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe(csv([...onchain, ...later]));
    }
    signedIn = OWNER;
    expect(await (await download()).text()).toBe(csv([...onchain, denied, ...later]));
  });

  it("GET activity.csv has the activity API's error responses", async () => {
    expect((await download("xyz")).status).toBe(400);
    expect((await download("CBOOOQDW4YA7JHDW4ELMKRFUUBJFBOJZGB4IXZJTHSAGUE4TWKJXUH5W")).status).toBe(404);
    allow = false;
    expect((await download()).status).toBe(429);
    enabled = false;
    expect((await download()).status).toBe(503);
  });
});
