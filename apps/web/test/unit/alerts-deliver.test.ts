// @vitest-environment node
import { createHmac } from "node:crypto";

import type { CardInfo } from "@mooring-live/x402-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sendEmail } from "../../lib/alerts/email";
import { runDenialAlert, runPaymentAlerts, type AlertDeps } from "../../lib/alerts/run";
import { countAlertsSince, listAlertLog, setEmailVerified, upsertAlertSettings } from "../../lib/alerts/store";
import { createGuardedFetch, sendWebhook } from "../../lib/alerts/webhook";
import { insertCard } from "../../lib/indexer/store";
import type { Denial, NewPayment } from "../../lib/indexer/types";
import { testDb } from "../helpers/pglite";

const CARD = "CCARDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const BARE = "CBAREAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "GOWNER";
const HOOK = "https://hooks.example/x";
const KEY = "re_test_placeholder";

const payment = (extra: Partial<NewPayment> = {}): NewPayment => ({
  eventId: "e1",
  card: CARD,
  direction: "out",
  counterparty: "GSHOP",
  amount: 20_000_000n,
  ledger: 10,
  txHash: "tx1",
  ts: new Date(Date.now() + 1_000),
  ...extra,
});

const info: CardInfo = {
  owner: OWNER,
  signer: new Uint8Array(32),
  token: "CSAC",
  label: "research",
  policy: { period_amount: 1_000_000_000n, period_duration: 86_400n, max_per_tx: 0n, expiry: 0n },
  state: 0,
  period: { start: 1n, spent: 0n },
  remaining: 1_000_000_000n,
  balance: 500_000_000n,
  allow_count: 1,
};

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response> = () => Response.json({ id: "re_1" })) {
  const calls: Call[] = [];
  const fn = (async (url: unknown, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return respond(String(url), init);
  }) as typeof globalThis.fetch;
  return { fn, calls };
}

/** Never answers; rejects only when the caller's signal aborts. */
const hang = (_url: string, init: RequestInit) =>
  new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal!.reason)));

describe("alert delivery", () => {
  let db: Awaited<ReturnType<typeof testDb>>;
  let reads: string[];
  let logs: unknown[];
  beforeEach(async () => {
    db = await testDb();
    await insertCard(db, { card: CARD, owner: OWNER, label: "research" });
    await insertCard(db, { card: BARE, owner: OWNER });
    reads = [];
    logs = [];
  });
  afterEach(async () => {
    await db.close();
  });

  const deps = (fetch: typeof globalThis.fetch, extra: Partial<AlertDeps> = {}): AlertDeps => ({
    sql: db,
    readInfo: async (card) => {
      reads.push(card);
      return info;
    },
    fetch,
    resendApiKey: KEY,
    from: "Mooring <alerts@mooring.live>",
    appUrl: "https://app.example",
    log: (m, x) => void logs.push([m, x]),
    ...extra,
  });

  async function settings(verified = true) {
    const s = await upsertAlertSettings(db, {
      card: CARD,
      owner: OWNER,
      email: "a@example.com",
      webhookUrl: HOOK,
      thresholdAmount: 10_000_000n,
    });
    if (verified) await setEmailVerified(db, CARD, "a@example.com");
    return s;
  }

  const rows = async () =>
    (await listAlertLog(db, CARD, 20)).map((r) => [r.channel, r.status, r.detail] as const).sort((a, b) => a[0].localeCompare(b[0]));

  it("sends the Resend request and a signed webhook, and logs both as sent", async () => {
    const s = await settings();
    const { fn, calls } = fakeFetch();
    await runPaymentAlerts(deps(fn), [payment()]);

    const mail = calls.find((c) => c.url === "https://api.resend.com/emails")!;
    expect(mail.init.method).toBe("POST");
    expect(new Headers(mail.init.headers).get("authorization")).toMatch(/^Bearer /);
    expect(JSON.parse(String(mail.init.body))).toEqual({
      from: "Mooring <alerts@mooring.live>",
      to: "a@example.com",
      subject: "[Mooring] Payment above your threshold — research",
      text: expect.stringContaining("2 USDC"),
      html: expect.stringContaining("2 USDC"),
    });

    const hook = calls.find((c) => c.url === HOOK)!;
    const headers = new Headers(hook.init.headers);
    const raw = String(hook.init.body);
    expect(headers.get("x-mooring-signature")).toBe(`sha256=${createHmac("sha256", s.webhookSecret!).update(raw).digest("hex")}`);
    expect(headers.get("x-mooring-event")).toBe("threshold");
    expect(headers.get("x-mooring-delivery")).toBe("threshold:tx1");
    expect(headers.get("content-type")).toBe("application/json");
    expect(hook.init.redirect).toBe("manual");
    expect(JSON.parse(raw)).toMatchObject({ id: "threshold:tx1", kind: "threshold", card: CARD });

    expect(await rows()).toEqual([
      ["email", "sent", null],
      ["webhook", "sent", null],
    ]);
    expect(reads).toEqual([CARD]);
  });

  it("dedupes: a second run with the same payments sends and records nothing", async () => {
    await settings();
    const { fn, calls } = fakeFetch();
    await runPaymentAlerts(deps(fn), [payment()]);
    await runPaymentAlerts(deps(fn), [payment()]);
    expect(calls).toHaveLength(2);
    expect(await rows()).toHaveLength(2);
  });

  it("an unverified address writes no row and keeps the key free; the webhook still goes out", async () => {
    await settings(false);
    const { fn, calls } = fakeFetch();
    await runPaymentAlerts(deps(fn), [payment()]);
    expect(calls.map((c) => c.url)).toEqual([HOOK]);
    expect(await rows()).toEqual([["webhook", "sent", null]]);

    // Confirmed later: the same alert can still be mailed, and the webhook is not repeated.
    await setEmailVerified(db, CARD, "a@example.com");
    await runPaymentAlerts(deps(fn), [payment()]);
    expect(calls.map((c) => c.url)).toEqual([HOOK, "https://api.resend.com/emails"]);
  });

  it("without an API key no e-mail row is written; the webhook still goes out", async () => {
    await settings();
    const { fn, calls } = fakeFetch();
    await runPaymentAlerts(deps(fn, { resendApiKey: undefined }), [payment()]);
    expect(calls.map((c) => c.url)).toEqual([HOOK]);
    expect(await rows()).toEqual([["webhook", "sent", null]]);
  });

  it("a timeout is logged as failed with a detail", async () => {
    await settings();
    const { fn } = fakeFetch(hang);
    await runPaymentAlerts(deps(fn, { timeoutMs: 20 }), [payment()]);
    expect(await rows()).toEqual([
      ["email", "failed", "timeout"],
      ["webhook", "failed", "timeout"],
    ]);
  });

  it("HTTP errors are logged without secrets", async () => {
    const s = await settings();
    const { fn } = fakeFetch((url) => new Response(url === HOOK ? "nope" : `bad key ${KEY} ${"x".repeat(400)}`, { status: 500 }));
    await runPaymentAlerts(deps(fn), [payment()]);
    const log = await rows();
    expect(log.map((r) => r[1])).toEqual(["failed", "failed"]);
    expect(log[0][2]!.length).toBeLessThanOrEqual(200);
    expect(log[1][2]).toBe("HTTP 500");
    const all = JSON.stringify([log, logs]);
    expect(all).not.toContain(KEY);
    expect(all).not.toContain(s.webhookSecret);
  });

  it("does nothing for a card without settings, and nothing is read", async () => {
    const { fn, calls } = fakeFetch();
    await runPaymentAlerts(deps(fn), [payment({ card: BARE })]);
    await runDenialAlert(deps(fn), { id: "d", card: BARE, ts: new Date(), payTo: "GSHOP", url: null, amount: 1n, reason: "over_budget", agent: "G" });
    expect(calls).toEqual([]);
    expect(reads).toEqual([]);
    expect(await listAlertLog(db, BARE, 10)).toEqual([]);
  });

  it("does not read the card for payments older than the settings", async () => {
    await settings();
    const { fn } = fakeFetch();
    await runPaymentAlerts(deps(fn), [payment({ ts: new Date("2020-01-01T00:00:00Z") })]);
    expect(reads).toEqual([]);
  });

  it("still sends the threshold alert when the card read fails, and never throws", async () => {
    await settings();
    const { fn, calls } = fakeFetch();
    const failing = deps(fn, { readInfo: async () => { throw new Error("rpc down"); } });
    await expect(runPaymentAlerts(failing, [payment()])).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    const noDb = deps(fn, { sql: { query: async () => { throw new Error("db down"); } } });
    await expect(runPaymentAlerts(noDb, [payment()])).resolves.toBeUndefined();
  });

  it("sends a denial alert once per hour", async () => {
    await settings();
    const { fn, calls } = fakeFetch();
    const d: Denial = { id: "d1", card: CARD, ts: new Date("2026-12-22T11:00:00Z"), payTo: "GSHOP", url: null, amount: 1n, reason: "over_budget", agent: "G" };
    await runDenialAlert(deps(fn), d);
    await runDenialAlert(deps(fn), { ...d, id: "d2", ts: new Date("2026-12-22T11:30:00Z") });
    expect(calls).toHaveLength(2);
    expect(await rows()).toHaveLength(2);
  });

  it("reads the card once for two payments", async () => {
    await settings();
    const { fn, calls } = fakeFetch();
    await runPaymentAlerts(deps(fn), [payment(), payment({ eventId: "e2", txHash: "tx2" })]);
    expect(reads).toEqual([CARD]);
    expect(calls).toHaveLength(4);
  });

  it("a failed webhook does not affect the e-mail", async () => {
    await settings();
    const { fn } = fakeFetch((url) => (url === HOOK ? new Response(null, { status: 500 }) : Response.json({ id: "re_1" })));
    await runPaymentAlerts(deps(fn), [payment()]);
    expect(await rows()).toEqual([
      ["email", "sent", null],
      ["webhook", "failed", "HTTP 500"],
    ]);
  });

  const webhookOnly = () => upsertAlertSettings(db, { card: CARD, owner: OWNER, webhookUrl: HOOK, thresholdAmount: 1n });
  const denialTo = (n: number): Denial => ({ id: `d${n}`, card: CARD, ts: new Date(), payTo: `GSHOP${n}`, url: null, amount: 1n, reason: "over_budget", agent: "G" });

  it("caps denial alerts at 10 per card per hour", async () => {
    await webhookOnly();
    const { fn, calls } = fakeFetch();
    for (let n = 0; n < 11; n++) await runDenialAlert(deps(fn), denialTo(n));
    expect(calls).toHaveLength(10);
    expect(await rows()).toHaveLength(10);
    expect(logs).toContainEqual(["denial alerts capped", { card: CARD }]);

    // Alerts older than an hour no longer count.
    await db.query("update alert_log set created_at = now() - interval '61 minutes' where dedupe_key like $1", ["%:GSHOP0:%"]);
    await runDenialAlert(deps(fn), denialTo(11));
    expect(calls).toHaveLength(11);
    await runDenialAlert(deps(fn, { now: () => Date.now() + 2 * 3_600_000 }), denialTo(12));
    expect(calls).toHaveLength(12);
  });

  it("caps threshold alerts at 20 per card per hour", async () => {
    await webhookOnly();
    const { fn, calls } = fakeFetch();
    await runPaymentAlerts(
      deps(fn),
      Array.from({ length: 21 }, (_, n) => payment({ eventId: `e${n}`, txHash: `tx${n}` })),
    );
    expect(calls).toHaveLength(20);
    expect(await countAlertsSince(db, CARD, "threshold", new Date(0))).toBe(20);
    expect(logs).toContainEqual(["threshold alerts capped", { card: CARD }]);
  });

  it("past the deadline nothing is claimed and the dropped events are counted", async () => {
    await settings();
    const { fn, calls } = fakeFetch();
    const two = [payment(), payment({ eventId: "e2", txHash: "tx2" })];
    await runPaymentAlerts(deps(fn), two, Date.now() - 1);
    expect(calls).toEqual([]);
    expect(await rows()).toEqual([]);
    expect(logs).toContainEqual(["alerts: deadline reached, events dropped", { dropped: 2 }]);

    await runPaymentAlerts(deps(fn), two, Date.now() + 20_000);
    expect(calls).toHaveLength(4);
  });

  it("sendEmail returns the id", async () => {
    const { fn } = fakeFetch();
    expect(await sendEmail({ apiKey: KEY, from: "f", to: "t", subject: "s", text: "x", html: "h", fetch: fn })).toEqual({ ok: true, id: "re_1" });
  });

  it("sendWebhook keeps the delivery header ASCII and reports the status", async () => {
    const { fn, calls } = fakeFetch(() => new Response(null, { status: 302 }));
    const event = { kind: "denial" as const, dedupeKey: "denial:é\nx", card: CARD, data: {} };
    expect(await sendWebhook({ url: HOOK, secret: "s", event, body: {}, fetch: fn })).toEqual({ ok: false, status: 302, detail: "HTTP 302" });
    expect(new Headers(calls[0].init.headers).get("x-mooring-delivery")).toBe("denial:??x");
  });

  it("the guarded fetch refuses private addresses and pins public ones", async () => {
    const { fn, calls } = fakeFetch(() => new Response("body", { status: 200 }));
    const pinned: string[][] = [];
    const guarded = (addresses: string[]) =>
      createGuardedFetch({
        allowLocal: false,
        lookup: async () => addresses,
        fetch: fn,
        dispatcherFor: (_host, a) => (pinned.push(a), {}),
        closeDispatcher: () => {},
      });
    await expect(guarded(["10.0.0.1"])(HOOK)).rejects.toThrow("blocked_url");
    await expect(guarded(["93.184.216.34"])("http://hooks.example/x")).rejects.toThrow("invalid_url");
    expect(calls).toEqual([]);
    expect((await guarded(["93.184.216.34"])(HOOK)).status).toBe(200);
    expect(pinned).toEqual([["93.184.216.34"]]);
  });
});
