/** One alert as an e-mail (subject, text, minimal HTML) and as a webhook body. */
import { explainDenial } from "@mooring-live/x402-client";

import type { AlertEvent } from "./evaluate";

export interface RenderedAlert {
  subject: string;
  text: string;
  html: string;
  webhookBody: object;
}

/** Refusals by the agent's own guard, not by the card. */
const GUARD_REASONS = new Set(["stopped", "daily_cap", "total_cap", "max_per_tx"]);

function denialTitle(reason: string): string {
  if (GUARD_REASONS.has(reason)) return "Stopped by the agent's local limits";
  const known = explainDenial({ code: reason });
  return known.code === "unknown" ? "A payment was refused" : known.title;
}

/** Agent-supplied text for a mail line: one line, at most `max` characters. */
const oneLine = (s: string): string => s.replace(/\p{Cc}+/gu, " ");

/** A known code reads as its title; anything else is shown as a short code. */
function denialReason(reason: string): string {
  if (GUARD_REASONS.has(reason) || explainDenial({ code: reason }).code !== "unknown") return denialTitle(reason);
  return `unknown reason (${oneLine(reason).slice(0, 64)})`;
}

const shortUrl = (url: string): string => {
  const line = oneLine(url);
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
};

function describe({ kind, data }: AlertEvent): { title: string; lines: string[] } {
  switch (kind) {
    case "threshold":
      return {
        title: "Payment above your threshold",
        lines: [`A payment of ${data.amount} USDC to ${data.payTo} reached your threshold of ${data.threshold} USDC.`],
      };
    case "low_balance":
      return { title: "Low balance", lines: [`The card holds ${data.balance} USDC, below your limit of ${data.limit} USDC.`] };
    case "budget80":
      return { title: "80 % of the period budget used", lines: [`${data.spent} of ${data.budget} USDC is spent in this period.`] };
    case "denial":
      return {
        title: denialTitle(data.reason),
        lines: [
          `A payment of ${data.amount} USDC to ${oneLine(data.payTo)} was refused: ${denialReason(data.reason)}.`,
          ...(data.url ? [`Service: ${shortUrl(data.url)}`] : []),
        ],
      };
    case "test":
      return { title: "Test alert", lines: ["Alerts for this card are set up."] };
  }
}

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function renderAlert(event: AlertEvent, ctx: { label: string | null; appUrl: string }): RenderedAlert {
  const { card } = event;
  // The label is owner-set on chain: keep it from breaking out of the subject line.
  const name = ctx.label?.replace(/\p{Cc}+/gu, " ").trim() || `${card.slice(0, 4)}…${card.slice(-4)}`;
  const link = `${ctx.appUrl.replace(/\/+$/, "")}/cards?card=${card}`;
  const { title, lines } = describe(event);
  const body = [...lines, `Card: ${name} (${card})`];
  return {
    subject: `[Mooring] ${title} — ${name}`,
    text: `${title}\n\n${body.join("\n")}\n\n${link}\n`,
    html: `<h2>${escapeHtml(title)}</h2>${body.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}<p><a href="${escapeHtml(link)}">Open Mooring</a></p>`,
    webhookBody: {
      id: event.dedupeKey,
      kind: event.kind,
      card,
      ts: event.data.ts ?? new Date().toISOString(),
      data: event.data,
      appUrl: link,
    },
  };
}
