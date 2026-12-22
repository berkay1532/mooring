// @vitest-environment node
import type { CardInfo } from "@mooring-live/x402-client";
import { describe, expect, it } from "vitest";

import { evaluateDenial, evaluatePayments } from "../../lib/alerts/evaluate";
import { renderAlert } from "../../lib/alerts/render";
import type { AlertSettings, Denial, NewPayment } from "../../lib/indexer/types";

const CARD = "CCARDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "GOWNER";
const SHOP = "GSHOP";
const NOW = Date.parse("2026-12-22T12:00:00Z");

const settings = (extra: Partial<AlertSettings> = {}): AlertSettings => ({
  card: CARD,
  owner: OWNER,
  email: "a@example.com",
  emailVerifiedAt: new Date("2026-12-01T00:00:00Z"),
  webhookUrl: null,
  webhookSecret: null,
  thresholdAmount: null,
  lowBalance: null,
  onDenial: true,
  onBudget80: true,
  createdAt: new Date("2026-12-20T00:00:00Z"),
  updatedAt: new Date("2026-12-20T00:00:00Z"),
  ...extra,
});

const payment = (extra: Partial<NewPayment> = {}): NewPayment => ({
  eventId: "e1",
  card: CARD,
  direction: "out",
  counterparty: SHOP,
  amount: 10_000_000n,
  ledger: 10,
  txHash: "tx1",
  ts: new Date("2026-12-22T11:00:00Z"),
  ...extra,
});

const info = (extra: { spent?: bigint; balance?: bigint } = {}): CardInfo => ({
  owner: OWNER,
  signer: new Uint8Array(32),
  token: "CSAC",
  label: "research",
  policy: { period_amount: 100_000_000n, period_duration: 86_400n, max_per_tx: 50_000_000n, expiry: 0n },
  state: 0,
  period: { start: 1_700_000_000n, spent: extra.spent ?? 0n },
  remaining: 100_000_000n - (extra.spent ?? 0n),
  balance: extra.balance ?? 500_000_000n,
  allow_count: 1,
});

const run = (s: AlertSettings, payments: NewPayment[], i: CardInfo | null = info()) =>
  evaluatePayments({ settings: s, payments, info: i, ownerAddress: OWNER, now: NOW });

describe("evaluatePayments", () => {
  it("threshold fires at and above the amount, keyed by tx hash", () => {
    const s = settings({ thresholdAmount: 10_000_000n });
    expect(run(s, [payment()])).toEqual([
      {
        kind: "threshold",
        dedupeKey: "threshold:tx1",
        card: CARD,
        data: { amount: "1", threshold: "1", payTo: SHOP, txHash: "tx1", ts: "2026-12-22T11:00:00.000Z" },
      },
    ]);
    expect(run(s, [payment({ amount: 10_000_001n })])).toHaveLength(1);
    expect(run(s, [payment({ amount: 9_999_999n })])).toEqual([]);
    expect(run(settings(), [payment()])).toEqual([]);
  });

  it("threshold never fires for a withdrawal to the owner, and incoming payments are ignored", () => {
    const s = settings({ thresholdAmount: 1n, lowBalance: 10_000_000_000n });
    expect(run(s, [payment({ counterparty: OWNER })]).map((e) => e.kind)).toEqual(["low_balance"]);
    expect(run(s, [payment({ direction: "in" })])).toEqual([]);
  });

  it("skips payments not newer than the settings row", () => {
    const s = settings({ thresholdAmount: 1n, lowBalance: 10_000_000_000n });
    expect(run(s, [payment({ ts: s.createdAt })], info({ spent: 100_000_000n }))).toEqual([]);
    expect(run(s, [payment({ ts: new Date("2026-12-01T00:00:00Z") })])).toEqual([]);
  });

  it("low_balance fires below the limit, once per UTC day of now", () => {
    const s = settings({ lowBalance: 20_000_000n });
    const events = run(s, [payment(), payment({ eventId: "e2", txHash: "tx2" })], info({ balance: 19_999_999n }));
    expect(events).toEqual([
      {
        kind: "low_balance",
        dedupeKey: `low_balance:${CARD}:2026-12-22`,
        card: CARD,
        data: { balance: "1.9999999", limit: "2", ts: "2026-12-22T11:00:00.000Z" },
      },
    ]);
    expect(run(s, [payment()], info({ balance: 20_000_000n }))).toEqual([]);
  });

  it("budget80 fires at exactly 80 %, keyed by the period start", () => {
    expect(run(settings(), [payment()], info({ spent: 80_000_000n }))).toEqual([
      {
        kind: "budget80",
        dedupeKey: `budget80:${CARD}:1700000000`,
        card: CARD,
        data: { spent: "8", budget: "10", periodStart: "1700000000", ts: "2026-12-22T11:00:00.000Z" },
      },
    ]);
    expect(run(settings(), [payment()], info({ spent: 79_999_999n }))).toEqual([]);
    expect(run(settings({ onBudget80: false }), [payment()], info({ spent: 100_000_000n }))).toEqual([]);
  });

  it("still evaluates the threshold when the card could not be read", () => {
    const s = settings({ thresholdAmount: 1n, lowBalance: 10_000_000_000n });
    expect(run(s, [payment()], null).map((e) => e.kind)).toEqual(["threshold"]);
  });
});

const denial = (extra: Partial<Denial> = {}): Denial => ({
  id: "d1",
  card: CARD,
  ts: new Date("2026-12-22T11:59:00Z"),
  payTo: SHOP,
  url: "https://shop.example/api",
  amount: 10_000n,
  reason: "over_budget",
  agent: "GAGENT",
  ...extra,
});

describe("evaluateDenial", () => {
  it("keys by card, reason, payee and UTC hour", () => {
    expect(evaluateDenial({ settings: settings(), denial: denial() })).toEqual([
      {
        kind: "denial",
        dedupeKey: `denial:${CARD}:over_budget:${SHOP}:2026-12-22T11`,
        card: CARD,
        data: { reason: "over_budget", amount: "0.001", payTo: SHOP, url: "https://shop.example/api", ts: "2026-12-22T11:59:00.000Z" },
      },
    ]);
  });

  it("skips `unknown` and a switched-off rule", () => {
    expect(evaluateDenial({ settings: settings(), denial: denial({ reason: "unknown" }) })).toEqual([]);
    expect(evaluateDenial({ settings: settings({ onDenial: false }), denial: denial() })).toEqual([]);
  });
});

describe("renderAlert", () => {
  const ctx = { label: "research", appUrl: "https://app.example" };
  const event = (reason: string) => evaluateDenial({ settings: settings(), denial: denial({ reason }) })[0];

  it("builds the subject and the webhook body", () => {
    const r = renderAlert(event("over_budget"), ctx);
    expect(r.subject).toBe("[Mooring] The card's budget for this period is used up — research");
    expect(r.webhookBody).toEqual({
      id: event("over_budget").dedupeKey,
      kind: "denial",
      card: CARD,
      ts: "2026-12-22T11:59:00.000Z",
      data: event("over_budget").data,
      appUrl: `https://app.example/cards?card=${CARD}`,
    });
    expect(r.text).toContain("0.001 USDC");
    expect(r.text).toContain(`https://app.example/cards?card=${CARD}`);
  });

  it("uses the short address without a label and one title for the local limits", () => {
    for (const reason of ["stopped", "daily_cap", "total_cap", "max_per_tx"]) {
      expect(renderAlert(event(reason), { ...ctx, label: null }).subject).toBe(
        "[Mooring] Stopped by the agent's local limits — CCAR…AAAA",
      );
    }
    expect(renderAlert(event("brand_new_code"), ctx).subject).toBe("[Mooring] A payment was refused — research");
  });

  it("prints a known reason as its title and an unknown one as a truncated code", () => {
    const known = renderAlert(event("over_budget"), ctx).text;
    expect(known).toContain("was refused: The card's budget for this period is used up.");
    expect(known).not.toContain("over_budget");
    const unknown = renderAlert(event("z".repeat(200)), ctx).text;
    expect(unknown).toContain(`was refused: unknown reason (${"z".repeat(64)}).`);
    expect(unknown).not.toContain("z".repeat(65));
  });

  it("truncates a long service URL to 120 characters", () => {
    const e = evaluateDenial({ settings: settings(), denial: denial({ url: `https://x/${"a".repeat(300)}` }) })[0];
    const line = renderAlert(e, ctx).text.split("\n").find((l) => l.startsWith("Service: "))!;
    expect(line.slice("Service: ".length)).toHaveLength(120);
    expect(line.endsWith("…")).toBe(true);
  });

  it("renders low balance and budget alerts", () => {
    const [low, budget] = run(settings({ lowBalance: 20_000_000n }), [payment()], info({ balance: 10_000_000n, spent: 80_000_000n }));
    const lowText = renderAlert(low, ctx);
    expect(lowText.subject).toBe("[Mooring] Low balance — research");
    expect(lowText.text).toContain("The card holds 1 USDC, below your limit of 2 USDC.");
    const budgetText = renderAlert(budget, ctx);
    expect(budgetText.subject).toBe("[Mooring] 80 % of the period budget used — research");
    expect(budgetText.text).toContain("8 of 10 USDC is spent in this period.");
  });

  it("escapes HTML and keeps the subject on one line", () => {
    const e = evaluateDenial({ settings: settings(), denial: denial({ url: "https://x/<script>" }) })[0];
    const r = renderAlert(e, { ...ctx, label: "a\r\nBcc: <b>" });
    expect(r.html).not.toContain("<script>");
    expect(r.html).not.toContain("<b>");
    expect(r.subject).not.toMatch(/[\r\n]/);
  });
});
