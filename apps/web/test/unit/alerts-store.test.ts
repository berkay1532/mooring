// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  countAlertsSince,
  countConfirmationsSince,
  getAlertSettings,
  getAlertSettingsForCards,
  insertDenial,
  listAlertLog,
  listDenials,
  recordAlert,
  setEmailVerified,
  updateAlertStatus,
  upsertAlertSettings,
} from "../../lib/alerts/store";
import { applyEvents, insertCard, listActivity, upsertLabel } from "../../lib/indexer/store";
import type { Denial, IndexedEvent } from "../../lib/indexer/types";
import { testDb } from "../helpers/pglite";

const CARD = "CCARDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "COTHERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "GOWNER";
const SHOP = "GSHOP";
const SAC = "CSAC";

const denial = (id: string, ts: string, extra: Partial<Denial> = {}): Denial => ({
  id,
  card: CARD,
  ts: new Date(ts),
  payTo: SHOP,
  url: "https://shop.example/api",
  amount: 10_000n,
  reason: "merchant",
  agent: "GAGENT",
  ...extra,
});

const transfer = (eventId: string, ledger: number, ts: string, from = CARD, to = SHOP): IndexedEvent => ({
  eventId,
  ledger,
  txHash: `tx-${eventId}`,
  ts,
  contract: SAC,
  kind: "transfer",
  payload: { from, to, amount: "5000" },
});

describe("alerts/store", () => {
  let db: Awaited<ReturnType<typeof testDb>>;
  beforeEach(async () => {
    db = await testDb();
    await insertCard(db, { card: CARD, owner: OWNER });
    await insertCard(db, { card: OTHER, owner: OWNER });
  });
  afterEach(async () => {
    await db.close();
  });

  it("loads the schema twice without error", async () => {
    await expect(db.applySchema()).resolves.toBeUndefined();
  });

  it("insertDenial stores once; listDenials is newest first, per card, with `before`", async () => {
    const a = denial("a", "2026-12-22T10:00:00.000Z", { url: null });
    expect(await insertDenial(db, a)).toBe(true);
    expect(await insertDenial(db, a)).toBe(false);
    await insertDenial(db, denial("b", "2026-12-22T11:00:00.000Z"));
    await insertDenial(db, denial("c", "2026-12-22T12:00:00.000Z", { card: OTHER }));

    const all = await listDenials(db, CARD, { limit: 10 });
    expect(all.map((d) => d.id)).toEqual(["b", "a"]);
    expect(all[1]).toEqual({ ...a, receivedAt: expect.any(Date) });
    expect((await listDenials(db, CARD, { limit: 1 })).map((d) => d.id)).toEqual(["b"]);
    expect((await listDenials(db, CARD, { limit: 10, before: all[0].ts })).map((d) => d.id)).toEqual(["a"]);
  });

  it("upsertAlertSettings keeps the secret and created_at, and resets verification when the e-mail changes", async () => {
    expect(await getAlertSettings(db, CARD)).toBeNull();
    const first = await upsertAlertSettings(db, { card: CARD, owner: OWNER, email: "a@example.com", thresholdAmount: 10_000_000n });
    expect(first.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(first).toMatchObject({
      owner: OWNER,
      email: "a@example.com",
      emailVerifiedAt: null,
      webhookUrl: null,
      thresholdAmount: 10_000_000n,
      lowBalance: null,
      onDenial: true,
      onBudget80: true,
    });

    expect(await setEmailVerified(db, CARD, "other@example.com")).toBe(false);
    expect(await setEmailVerified(db, CARD, "a@example.com")).toBe(true);
    await db.query("update alert_settings set updated_at = '2020-01-01' where card = $1", [CARD]);

    const same = await upsertAlertSettings(db, {
      card: CARD,
      owner: OWNER,
      email: "a@example.com",
      webhookUrl: "https://hooks.example/x",
      lowBalance: 5n,
      onDenial: false,
      onBudget80: false,
    });
    expect(same.webhookSecret).toBe(first.webhookSecret);
    expect(same.createdAt).toEqual(first.createdAt);
    expect(same.emailVerifiedAt).toBeInstanceOf(Date);
    expect(same.updatedAt.getUTCFullYear()).toBeGreaterThan(2020);
    expect(same).toMatchObject({ webhookUrl: "https://hooks.example/x", thresholdAmount: null, lowBalance: 5n, onDenial: false, onBudget80: false });

    const changed = await upsertAlertSettings(db, { card: CARD, owner: OWNER, email: "b@example.com" });
    expect(changed.emailVerifiedAt).toBeNull();
    expect(changed.webhookSecret).toBe(first.webhookSecret);
    expect(await getAlertSettings(db, CARD)).toEqual(changed);

    const other = await upsertAlertSettings(db, { card: OTHER, owner: OWNER });
    expect(other.webhookSecret).not.toBe(first.webhookSecret);
  });

  it("recordAlert dedupes on (key, channel); the log lists newest first and counts distinct alerts", async () => {
    const row = { card: CARD, kind: "test", dedupeKey: "test:1", channel: "email" as const, status: "sent" as const };
    expect(await recordAlert(db, row)).toBe(true);
    expect(await recordAlert(db, row)).toBe(false);
    expect(await recordAlert(db, { ...row, channel: "webhook", status: "failed", detail: "HTTP 500" })).toBe(true);
    expect(await recordAlert(db, { ...row, dedupeKey: "test:2" })).toBe(true);
    await recordAlert(db, { ...row, card: OTHER, dedupeKey: "test:3" });

    const log = await listAlertLog(db, CARD, 2);
    expect(log.map((r) => [r.dedupeKey, r.channel, r.status, r.detail])).toEqual([
      ["test:2", "email", "sent", null],
      ["test:1", "webhook", "failed", "HTTP 500"],
    ]);
    expect(log[0]).toMatchObject({ id: expect.any(Number), card: CARD, kind: "test", createdAt: expect.any(Date) });

    expect(await countAlertsSince(db, CARD, "test", new Date(Date.now() - 60_000))).toBe(2);
    expect(await countAlertsSince(db, CARD, "denial", new Date(Date.now() - 60_000))).toBe(0);
    expect(await countAlertsSince(db, CARD, "test", new Date(Date.now() + 60_000))).toBe(0);
  });

  it("countConfirmationsSince counts one address over every card, ignoring case", async () => {
    const add = (card: string, email: string, at: number, kind = "confirm") =>
      recordAlert(db, { card, kind, dedupeKey: `${kind}:${card}:${email}:${at}`, channel: "email", status: "sent" });
    await add(CARD, "a@example.com", 1);
    await add(OTHER, "A@Example.com", 2);
    await add(CARD, "aa@example.com", 3);
    await add(CARD, "a@example.com", 4, "test");
    expect(await countConfirmationsSince(db, "a@example.com", new Date(Date.now() - 60_000))).toBe(2);
    expect(await countConfirmationsSince(db, "a@example.com", new Date(Date.now() + 60_000))).toBe(0);
  });

  it("updateAlertStatus rewrites one (key, channel) row", async () => {
    const row = { card: CARD, kind: "test", dedupeKey: "test:1", status: "skipped" as const };
    await recordAlert(db, { ...row, channel: "email" });
    await recordAlert(db, { ...row, channel: "webhook" });
    await updateAlertStatus(db, { dedupeKey: "test:1", channel: "webhook", status: "failed", detail: "HTTP 500" });
    const log = await listAlertLog(db, CARD, 10);
    expect(log.map((r) => [r.channel, r.status, r.detail]).sort()).toEqual([
      ["email", "skipped", null],
      ["webhook", "failed", "HTTP 500"],
    ]);
  });

  it("getAlertSettingsForCards returns only cards that have a row", async () => {
    await upsertAlertSettings(db, { card: CARD, owner: OWNER });
    expect((await getAlertSettingsForCards(db, [CARD, OTHER])).map((s) => s.card)).toEqual([CARD]);
    expect(await getAlertSettingsForCards(db, [])).toEqual([]);
  });

  it("applyEvents returns only the payments it inserted", async () => {
    const events = [transfer("e1", 10, "2026-12-22T10:00:00Z"), transfer("e2", 11, "2026-12-22T10:05:00Z", CARD, OTHER)];
    const first = await applyEvents(db, events, new Set([CARD, OTHER]), "CFACTORY");
    expect(first.written).toBe(3);
    expect(first.payments[0]).toEqual({
      eventId: "e1",
      card: CARD,
      direction: "out",
      counterparty: SHOP,
      amount: 5000n,
      ledger: 10,
      txHash: "tx-e1",
      ts: new Date("2026-12-22T10:00:00Z"),
    });
    expect(first.payments.map((p) => [p.eventId, p.card, p.direction])).toEqual([
      ["e1", CARD, "out"],
      ["e2:out", CARD, "out"],
      ["e2:in", OTHER, "in"],
    ]);
    expect(await applyEvents(db, events, new Set([CARD, OTHER]), "CFACTORY")).toEqual({ written: 0, payments: [], signerChanged: [] });
  });

  describe("listActivity with includeDenials", () => {
    beforeEach(async () => {
      await applyEvents(
        db,
        [transfer("e1", 10, "2026-12-22T10:00:00Z"), transfer("e2", 20, "2026-12-22T12:00:00Z")],
        new Set([CARD]),
        "CFACTORY",
      );
      await insertDenial(db, denial("d1", "2026-12-22T09:00:00.000Z"));
      await insertDenial(db, denial("d2", "2026-12-22T11:00:00.500Z", { payTo: "GUNKNOWN", url: null }));
      await insertDenial(db, denial("d3", "2026-12-22T12:00:00.000Z"));
      await insertDenial(db, denial("x", "2026-12-22T11:00:00.000Z", { card: OTHER }));
      await upsertLabel(db, { card: CARD, payTo: SHOP, name: "shop.example", url: "https://shop.example/api" });
    });

    const ORDER = ["e2", "denial:d3", "denial:d2", "e1", "denial:d1"];

    it("interleaves denials by time", async () => {
      const { items, nextCursor } = await listActivity(db, CARD, { includeDenials: true });
      expect(items.map((i) => i.id)).toEqual(ORDER);
      expect(nextCursor).toBeNull();
      expect(items[1]).toEqual({
        id: "denial:d3",
        kind: "denied",
        ledger: null,
        txHash: null,
        ts: "2026-12-22T12:00:00.000Z",
        amount: "10000",
        counterparty: SHOP,
        payload: { reason: "merchant", url: "https://shop.example/api", agent: "GAGENT" },
        merchantName: "shop.example",
      });
      expect(items[2].merchantName).toBeNull();
      expect(items[0]).not.toHaveProperty("merchantName");
      expect(items[0]).toMatchObject({ kind: "payment", ledger: 20, txHash: "tx-e2" });
    });

    it("pages one row at a time with the ts cursor", async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof listActivity>> = await listActivity(db, CARD, { includeDenials: true, limit: 1, cursor });
        seen.push(...page.items.map((i) => i.id));
        cursor = page.nextCursor;
        if (cursor) expect(cursor).toBe(`ts:${page.items[0].ts}:${page.items[0].id}`);
      } while (cursor);
      expect(seen).toEqual(ORDER);
    });

    it("accepts a ledger:id cursor from the on-chain feed", async () => {
      const anon = await listActivity(db, CARD, { limit: 1 });
      expect(anon.nextCursor).toBe("20:e2");
      const mixed = await listActivity(db, CARD, { includeDenials: true, cursor: anon.nextCursor });
      expect(mixed.items.map((i) => i.id)).toEqual(ORDER.slice(1));
    });

    it("leaves the on-chain feed free of denials without the flag", async () => {
      const page = await listActivity(db, CARD);
      expect(page.items.map((i) => i.id)).toEqual(["e2", "e1"]);
    });
  });
});
