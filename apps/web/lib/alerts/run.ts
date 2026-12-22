/**
 * Evaluate → claim in `alert_log` → deliver → record the outcome (spec §2.5).
 * Both entry points swallow every error: an alert never fails the tick or the
 * denial report. No retries; failures stay visible in the log.
 */
import type { CardInfo } from "@mooring-live/x402-client";

import type { SqlClient } from "../indexer/db";
import { getCard } from "../indexer/store";
import type { AlertChannel, AlertSettings, Denial, NewPayment } from "../indexer/types";
import { sendEmail } from "./email";
import { alertablePayments, evaluateDenial, evaluatePayments, type AlertEvent } from "./evaluate";
import { renderAlert, type RenderedAlert } from "./render";
import { countAlertsSince, getAlertSettings, getAlertSettingsForCards, recordAlert, updateAlertStatus } from "./store";
import { sendWebhook } from "./webhook";

export interface AlertDeps {
  sql: SqlClient;
  readInfo: (card: string) => Promise<CardInfo>;
  /** Used for Resend. */
  fetch: typeof globalThis.fetch;
  /** Used for owner-supplied webhook URLs; production passes the SSRF-guarded fetch. Defaults to `fetch`. */
  webhookFetch?: typeof globalThis.fetch;
  /** Without it no e-mail is sent or logged. */
  resendApiKey?: string;
  from: string;
  appUrl: string;
  /** Unix milliseconds. */
  now?: () => number;
  /** Per delivery and for the card read. */
  timeoutMs?: number;
  log?: (message: string, extra?: Record<string, unknown>) => void;
}

/** What sending an already evaluated event needs: no chain access. */
export type DeliveryDeps = Omit<AlertDeps, "readInfo">;

/** Alerts per card per hour, for the kinds an agent or a busy card can multiply. */
const HOURLY_CAPS: Partial<Record<AlertEvent["kind"], number>> = { denial: 10, threshold: 20 };
/** How long one payment batch may keep starting deliveries. */
export const DELIVERY_BUDGET_MS = 20_000;

async function capped(deps: AlertDeps, event: AlertEvent): Promise<boolean> {
  const cap = HOURLY_CAPS[event.kind];
  if (cap === undefined) return false;
  const since = new Date((deps.now ?? Date.now)() - 3_600_000);
  if ((await countAlertsSince(deps.sql, event.card, event.kind, since)) < cap) return false;
  deps.log?.(`${event.kind} alerts capped`, { card: event.card });
  return true;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Rejects with `timeout` when `promise` takes longer than `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/** Claims `(dedupeKey, channel)` and sends; a claimed key is never sent again. */
async function deliverChannel(
  deps: DeliveryDeps,
  settings: AlertSettings,
  event: AlertEvent,
  rendered: RenderedAlert,
  channel: AlertChannel,
): Promise<void> {
  const key = { dedupeKey: event.dedupeKey, channel };
  // `skipped` until the outcome is known.
  if (!(await recordAlert(deps.sql, { ...key, card: event.card, kind: event.kind, status: "skipped" }))) return;

  const common = { timeoutMs: deps.timeoutMs };
  const result =
    channel === "email"
      ? await sendEmail({
          ...common,
          apiKey: deps.resendApiKey!,
          from: deps.from,
          to: settings.email!,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
          fetch: deps.fetch,
        })
      : await sendWebhook({
          ...common,
          url: settings.webhookUrl!,
          secret: settings.webhookSecret!,
          event,
          body: rendered.webhookBody,
          fetch: deps.webhookFetch ?? deps.fetch,
        });
  await updateAlertStatus(deps.sql, {
    ...key,
    status: result.ok ? "sent" : "failed",
    detail: result.ok ? null : result.detail,
  });
}

/**
 * Sends one event on every usable channel. An unverified address, or no API
 * key, leaves the e-mail key unclaimed so a later evaluation can still send it.
 */
export async function deliverAlert(deps: DeliveryDeps, settings: AlertSettings, event: AlertEvent, label: string | null): Promise<void> {
  const rendered = renderAlert(event, { label, appUrl: deps.appUrl });
  const channels: AlertChannel[] = [];
  if (settings.email && settings.emailVerifiedAt && deps.resendApiKey) channels.push("email");
  if (settings.webhookUrl && settings.webhookSecret) channels.push("webhook");
  await Promise.all(
    channels.map(async (channel) => {
      try {
        await deliverChannel(deps, settings, event, rendered, channel);
      } catch (e) {
        deps.log?.("alerts: delivery failed", { card: event.card, channel, error: message(e) });
      }
    }),
  );
}

/** `deadline` (Unix ms): no event is claimed past it; the rest are dropped and counted. */
export async function runPaymentAlerts(deps: AlertDeps, payments: NewPayment[], deadline?: number): Promise<void> {
  const now = deps.now ?? Date.now;
  const until = deadline ?? now() + DELIVERY_BUDGET_MS;
  let dropped = 0;
  try {
    const cards = [...new Set(payments.filter((p) => p.direction === "out").map((p) => p.card))];
    const rows = await getAlertSettingsForCards(deps.sql, cards);
    await Promise.all(
      rows.map(async (settings) => {
        const card = settings.card;
        try {
          const own = alertablePayments(settings, payments);
          if (own.length === 0) return;
          let info: CardInfo | null = null;
          try {
            info = await withTimeout(deps.readInfo(card), deps.timeoutMs ?? 5000);
          } catch (e) {
            deps.log?.("alerts: card read failed", { card, error: message(e) });
          }
          const events = evaluatePayments({
            settings,
            payments: own,
            info,
            ownerAddress: info?.owner ?? settings.owner,
            now: now(),
          });
          if (events.length === 0) return;
          const label = info?.label || (await getCard(deps.sql, card))?.label || null;
          for (const [i, event] of events.entries()) {
            if (now() >= until) {
              dropped += events.length - i;
              break;
            }
            if (!(await capped(deps, event))) await deliverAlert(deps, settings, event, label);
          }
        } catch (e) {
          deps.log?.("alerts: evaluation failed", { card, error: message(e) });
        }
      }),
    );
  } catch (e) {
    deps.log?.("alerts: payment alerts failed", { error: message(e) });
  }
  if (dropped > 0) deps.log?.("alerts: deadline reached, events dropped", { dropped });
}

export async function runDenialAlert(deps: AlertDeps, denial: Denial): Promise<void> {
  try {
    const settings = await getAlertSettings(deps.sql, denial.card);
    if (!settings) return;
    const events = evaluateDenial({ settings, denial });
    if (events.length === 0) return;
    const label = (await getCard(deps.sql, denial.card))?.label || null;
    for (const event of events) {
      if (!(await capped(deps, event))) await deliverAlert(deps, settings, event, label);
    }
  } catch (e) {
    deps.log?.("alerts: denial alert failed", { card: denial.card, error: message(e) });
  }
}
