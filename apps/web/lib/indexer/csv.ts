/** The per-card activity export (spec §2.6): RFC 4180 CSV, oldest first. */
import { formatUsdc } from "@mooring-live/x402-client";

import type { SqlClient } from "./db";
import { listActivity, listMerchants, type ActivityRow } from "./store";

const HEADER = ["ts", "kind", "amount_usdc", "counterparty", "merchant_name", "tx_hash", "ledger", "details"];
const PAGE = 200;

const usdc = (base: unknown): string => formatUsdc(String(base ?? "0"));

/** One line of plain words per row; a denial's details are its reason. */
function describe(i: ActivityRow): string {
  const p = i.payload;
  switch (i.kind) {
    case "denied":
      return String(p.reason ?? "");
    case "payment":
      return `payment to ${i.counterparty ?? ""}`;
    case "funded":
      return `funded by ${i.counterparty ?? ""}`;
    case "withdrawn":
      return `withdrawal to ${String(p.to ?? "")}`;
    case "created":
      return "card created";
    case "merchant_added":
      return `merchant added ${String(p.merchant ?? "")}`;
    case "merchant_removed":
      return `merchant removed ${String(p.merchant ?? "")}`;
    case "policy_changed": {
      const expiry = Number(p.expiry ?? 0);
      return (
        `policy updated: ${usdc(p.period_amount)} USDC per ${String(p.period_duration ?? "")} s, ` +
        `max ${usdc(p.max_per_tx)} USDC per payment` +
        (expiry > 0 ? `, expires ${new Date(expiry * 1000).toISOString()}` : "")
      );
    }
    case "signer_changed":
      return "agent signer rotated";
    case "label_changed":
      return `renamed to ${String(p.label ?? "")}`;
    case "state_changed": {
      const name = String(p.stateName ?? "");
      return name === "active" ? "unfrozen" : name;
    }
    default:
      return String(i.kind);
  }
}

/**
 * Quotes per RFC 4180. Labels and denial reasons are free text, so a field a
 * spreadsheet would run as a formula also gets a leading apostrophe.
 */
function field(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/**
 * The card's history as CSV, oldest first; past `max` rows the newest are kept.
 * `includeDenials` is owner-only: the caller must have checked the session.
 */
export async function activityCsv(
  sql: SqlClient,
  card: string,
  opts: { includeDenials: boolean; max?: number },
): Promise<string> {
  const max = opts.max ?? 5000;
  const items: ActivityRow[] = [];
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<typeof listActivity>> = await listActivity(sql, card, {
      limit: Math.min(PAGE, max - items.length),
      cursor,
      includeDenials: opts.includeDenials,
    });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor && items.length < max);

  const names = new Map((await listMerchants(sql, card)).map((m) => [m.payTo, m.name]));
  const lines = items.reverse().map((i) => {
    // A withdrawal is a card event, so its amount and destination are in the payload.
    const withdrawn = i.kind === "withdrawn";
    const amount = withdrawn ? i.payload.amount : i.amount;
    const counterparty = withdrawn ? String(i.payload.to ?? "") : (i.counterparty ?? "");
    return [
      i.ts,
      i.kind,
      amount === null || amount === undefined ? "" : usdc(amount),
      counterparty,
      i.merchantName ?? names.get(counterparty) ?? "",
      i.txHash ?? "",
      i.ledger === null ? "" : String(i.ledger),
      describe(i),
    ];
  });
  return [HEADER, ...lines].map((row) => `${row.map(field).join(",")}\r\n`).join("");
}
