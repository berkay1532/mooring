/** The alert rules and their dedupe keys (spec §2.5). Pure: no clock, database or network. */
import { formatUsdc, type CardInfo } from "@mooring-live/x402-client";

import type { AlertSettings, Denial, NewPayment } from "../indexer/types";

export type AlertKind = "threshold" | "low_balance" | "budget80" | "denial" | "test";

export interface AlertEvent {
  kind: AlertKind;
  dedupeKey: string;
  card: string;
  /** Amounts are decimal USDC strings; `ts` is ISO-8601. */
  data: Record<string, string>;
}

export interface EvaluatePaymentsInput {
  settings: AlertSettings;
  payments: NewPayment[];
  /** Null when the card could not be read: only the threshold rule runs. */
  info: CardInfo | null;
  ownerAddress: string;
  /** Unix milliseconds. */
  now: number;
}

/** The card's outgoing payments that are newer than its settings: indexer catch-up never alerts. */
export function alertablePayments(settings: AlertSettings, payments: NewPayment[]): NewPayment[] {
  return payments.filter((p) => p.card === settings.card && p.direction === "out" && p.ts > settings.createdAt);
}

export function evaluatePayments({ settings, payments, info, ownerAddress, now }: EvaluatePaymentsInput): AlertEvent[] {
  const card = settings.card;
  const out = alertablePayments(settings, payments);
  const last = out.at(-1);
  if (!last) return [];
  const events: AlertEvent[] = [];
  const { thresholdAmount, lowBalance } = settings;

  if (thresholdAmount !== null) {
    for (const p of out) {
      // A withdrawal is the owner moving their own money.
      if (p.counterparty === ownerAddress || p.amount < thresholdAmount) continue;
      events.push({
        kind: "threshold",
        dedupeKey: `threshold:${p.txHash ?? p.eventId}`,
        card,
        data: {
          amount: formatUsdc(p.amount),
          threshold: formatUsdc(thresholdAmount),
          payTo: p.counterparty,
          ...(p.txHash ? { txHash: p.txHash } : {}),
          ts: p.ts.toISOString(),
        },
      });
    }
  }
  if (!info) return events;

  const ts = last.ts.toISOString();
  if (lowBalance !== null && info.balance < lowBalance) {
    events.push({
      kind: "low_balance",
      dedupeKey: `low_balance:${card}:${new Date(now).toISOString().slice(0, 10)}`,
      card,
      data: { balance: formatUsdc(info.balance), limit: formatUsdc(lowBalance), ts },
    });
  }
  const budget = info.policy.period_amount;
  if (settings.onBudget80 && budget > 0n && info.period.spent * 10n >= budget * 8n) {
    events.push({
      kind: "budget80",
      dedupeKey: `budget80:${card}:${info.period.start}`,
      card,
      data: { spent: formatUsdc(info.period.spent), budget: formatUsdc(budget), periodStart: String(info.period.start), ts },
    });
  }
  return events;
}

export function evaluateDenial({ settings, denial }: { settings: AlertSettings; denial: Denial }): AlertEvent[] {
  if (!settings.onDenial || denial.reason === "unknown") return [];
  const ts = denial.ts.toISOString();
  return [
    {
      kind: "denial",
      dedupeKey: `denial:${denial.card}:${denial.reason}:${denial.payTo}:${ts.slice(0, 13)}`,
      card: denial.card,
      data: {
        reason: denial.reason,
        amount: formatUsdc(denial.amount),
        payTo: denial.payTo,
        ...(denial.url ? { url: denial.url } : {}),
        ts,
      },
    },
  ];
}
