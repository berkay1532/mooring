/**
 * SQL for denial reports, alert settings and the alert log. Amounts are bigint
 * base units here and `numeric(30,0)` in the database.
 */
import { randomBytes } from "node:crypto";

import type { SqlClient } from "../indexer/db";
import type { AlertChannel, AlertLogRow, AlertSettings, AlertStatus, Denial } from "../indexer/types";

const date = (v: string | Date): Date => new Date(v);
const dateOrNull = (v: string | Date | null): Date | null => (v === null ? null : new Date(v));
const bigOrNull = (v: string | null): bigint | null => (v === null ? null : BigInt(v));

/** Returns false when a denial with this receipt id is already stored. */
export async function insertDenial(sql: SqlClient, d: Denial): Promise<boolean> {
  const rows = await sql.query(
    `insert into denials (id, card, ts, pay_to, url, amount, reason, agent)
     values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (id) do nothing returning id`,
    [d.id, d.card, d.ts.toISOString(), d.payTo, d.url, d.amount.toString(), d.reason, d.agent],
  );
  return rows.length > 0;
}

/** Newest first; `before` keeps only denials strictly older than it. */
export async function listDenials(sql: SqlClient, card: string, opts: { limit: number; before?: Date | null }): Promise<Denial[]> {
  const rows = await sql.query<{
    id: string;
    card: string;
    ts: string | Date;
    pay_to: string;
    url: string | null;
    amount: string;
    reason: string;
    agent: string;
    received_at: string | Date;
  }>(
    `select id, card, ts, pay_to, url, amount::text as amount, reason, agent, received_at
     from denials
     where card = $1 and ($2::timestamptz is null or ts < $2::timestamptz)
     order by ts desc, id desc
     limit $3`,
    [card, opts.before?.toISOString() ?? null, opts.limit],
  );
  return rows.map((r) => ({
    id: r.id,
    card: r.card,
    ts: date(r.ts),
    payTo: r.pay_to,
    url: r.url,
    amount: BigInt(r.amount),
    reason: r.reason,
    agent: r.agent,
    receivedAt: date(r.received_at),
  }));
}

interface SettingsRow {
  card: string;
  owner: string;
  email: string | null;
  email_verified_at: string | Date | null;
  webhook_url: string | null;
  webhook_secret: string | null;
  threshold_amount: string | null;
  low_balance: string | null;
  on_denial: boolean;
  on_budget80: boolean;
  created_at: string | Date;
  updated_at: string | Date;
}

const SETTINGS_COLUMNS = `card, owner, email, email_verified_at, webhook_url, webhook_secret,
  threshold_amount::text as threshold_amount, low_balance::text as low_balance,
  on_denial, on_budget80, created_at, updated_at`;

const toSettings = (r: SettingsRow): AlertSettings => ({
  card: r.card,
  owner: r.owner,
  email: r.email,
  emailVerifiedAt: dateOrNull(r.email_verified_at),
  webhookUrl: r.webhook_url,
  webhookSecret: r.webhook_secret,
  thresholdAmount: bigOrNull(r.threshold_amount),
  lowBalance: bigOrNull(r.low_balance),
  onDenial: r.on_denial,
  onBudget80: r.on_budget80,
  createdAt: date(r.created_at),
  updatedAt: date(r.updated_at),
});

export async function getAlertSettings(sql: SqlClient, card: string): Promise<AlertSettings | null> {
  const rows = await sql.query<SettingsRow>(`select ${SETTINGS_COLUMNS} from alert_settings where card = $1`, [card]);
  return rows[0] ? toSettings(rows[0]) : null;
}

/** The settings rows of any of `cards`, in one query. */
export async function getAlertSettingsForCards(sql: SqlClient, cards: string[]): Promise<AlertSettings[]> {
  if (cards.length === 0) return [];
  const rows = await sql.query<SettingsRow>(`select ${SETTINGS_COLUMNS} from alert_settings where card = any($1::text[])`, [cards]);
  return rows.map(toSettings);
}

export interface AlertSettingsInput {
  card: string;
  owner: string;
  email?: string | null;
  webhookUrl?: string | null;
  thresholdAmount?: bigint | null;
  lowBalance?: bigint | null;
  onDenial?: boolean;
  onBudget80?: boolean;
}

/**
 * Replaces the editable settings (an omitted field is cleared; the two switches
 * default to on). The webhook secret is generated on the first save and kept,
 * as is `created_at`; a changed e-mail address has to be confirmed again.
 */
export async function upsertAlertSettings(sql: SqlClient, s: AlertSettingsInput): Promise<AlertSettings> {
  const rows = await sql.query<SettingsRow>(
    `insert into alert_settings (card, owner, email, webhook_url, webhook_secret, threshold_amount, low_balance, on_denial, on_budget80)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (card) do update set
       owner = excluded.owner,
       email_verified_at = case when alert_settings.email is distinct from excluded.email then null
                                else alert_settings.email_verified_at end,
       email = excluded.email,
       webhook_url = excluded.webhook_url,
       webhook_secret = coalesce(alert_settings.webhook_secret, excluded.webhook_secret),
       threshold_amount = excluded.threshold_amount,
       low_balance = excluded.low_balance,
       on_denial = excluded.on_denial,
       on_budget80 = excluded.on_budget80,
       updated_at = now()
     returning ${SETTINGS_COLUMNS}`,
    [
      s.card,
      s.owner,
      s.email ?? null,
      s.webhookUrl ?? null,
      randomBytes(32).toString("hex"),
      s.thresholdAmount?.toString() ?? null,
      s.lowBalance?.toString() ?? null,
      s.onDenial ?? true,
      s.onBudget80 ?? true,
    ],
  );
  return toSettings(rows[0]);
}

/** Marks `email` as confirmed; false when it is no longer the card's address. */
export async function setEmailVerified(sql: SqlClient, card: string, email: string): Promise<boolean> {
  const rows = await sql.query(
    "update alert_settings set email_verified_at = now() where card = $1 and email = $2 returning card",
    [card, email],
  );
  return rows.length > 0;
}

/** Returns false when this `(dedupeKey, channel)` is already in the log. */
export async function recordAlert(
  sql: SqlClient,
  row: { card: string; kind: string; dedupeKey: string; channel: AlertChannel; status: AlertStatus; detail?: string | null },
): Promise<boolean> {
  const rows = await sql.query(
    `insert into alert_log (card, kind, dedupe_key, channel, status, detail)
     values ($1, $2, $3, $4, $5, $6) on conflict (dedupe_key, channel) do nothing returning id`,
    [row.card, row.kind, row.dedupeKey, row.channel, row.status, row.detail ?? null],
  );
  return rows.length > 0;
}

/** Sets the outcome of a delivery that `recordAlert` claimed. */
export async function updateAlertStatus(
  sql: SqlClient,
  row: { dedupeKey: string; channel: AlertChannel; status: "sent" | "failed"; detail?: string | null },
): Promise<void> {
  await sql.query("update alert_log set status = $3, detail = $4 where dedupe_key = $1 and channel = $2", [
    row.dedupeKey,
    row.channel,
    row.status,
    row.detail ?? null,
  ]);
}

export async function listAlertLog(sql: SqlClient, card: string, limit: number): Promise<AlertLogRow[]> {
  const rows = await sql.query<{
    id: string;
    card: string;
    kind: string;
    dedupe_key: string;
    channel: AlertChannel;
    status: AlertStatus;
    detail: string | null;
    created_at: string | Date;
  }>(
    `select id::text as id, card, kind, dedupe_key, channel, status, detail, created_at
     from alert_log where card = $1
     order by created_at desc, alert_log.id desc
     limit $2`,
    [card, limit],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    card: r.card,
    kind: r.kind,
    dedupeKey: r.dedupe_key,
    channel: r.channel,
    status: r.status,
    detail: r.detail,
    createdAt: date(r.created_at),
  }));
}

/** Alerts of one kind since `since`; an alert sent on both channels counts once. */
export async function countAlertsSince(sql: SqlClient, card: string, kind: string, since: Date): Promise<number> {
  const rows = await sql.query<{ n: string }>(
    "select count(distinct dedupe_key)::text as n from alert_log where card = $1 and kind = $2 and created_at >= $3",
    [card, kind, since.toISOString()],
  );
  return Number(rows[0]?.n ?? 0);
}

/** Confirmation mails to one address since `since`, over every card. The key is `confirm:<card>:<email>:<ms>`. */
export async function countConfirmationsSince(sql: SqlClient, email: string, since: Date): Promise<number> {
  const rows = await sql.query<{ n: string }>(
    `select count(*)::text as n from alert_log
     where kind = 'confirm' and lower(split_part(dedupe_key, ':', 3)) = lower($1) and created_at >= $2`,
    [email, since.toISOString()],
  );
  return Number(rows[0]?.n ?? 0);
}
