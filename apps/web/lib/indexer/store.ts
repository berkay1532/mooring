/**
 * Every SQL statement the indexer runs, in one place. All writes are idempotent
 * (`ON CONFLICT DO NOTHING` / upserts) so a page can be re-applied after a crash.
 * Amounts travel as decimal strings; the API never sees a bigint or a float.
 */
import type { SqlClient } from "./db";
import type { CardEventKind, IndexedEvent, NewPayment, Payload } from "./types";

export interface CardRow {
  card: string;
  owner: string;
  label: string | null;
  factory: string | null;
  created_ledger: number | null;
  created_tx: string | null;
  created_at: string | null;
  tracked_by: "factory" | "manual";
  backfilled_at: string | null;
}

export interface ActivityRow {
  id: string;
  /** `denied` rows appear only with `includeDenials`. */
  kind: CardEventKind | "payment" | "funded" | "denied";
  /** Null for `denied` rows, which never reached the chain. */
  ledger: number | null;
  txHash: string | null;
  ts: string;
  amount: string | null;
  counterparty: string | null;
  payload: Payload;
  /** Set on `denied` rows only; the API adds names to on-chain rows itself. */
  merchantName?: string | null;
}

export interface MerchantRow {
  payTo: string;
  addedAt: string;
  addedTx: string | null;
  removedAt: string | null;
  name: string | null;
  url: string | null;
}

export interface IndexerState {
  cursor: string | null;
  last_ledger: number | null;
  last_tick: string | null;
  tick_lock: string | null;
  backfill_done: boolean;
}

export async function insertCard(
  sql: SqlClient,
  c: {
    card: string;
    owner: string;
    factory?: string | null;
    createdLedger?: number | null;
    createdTx?: string | null;
    createdAt?: string | null;
    trackedBy?: "factory" | "manual";
    label?: string | null;
  },
): Promise<void> {
  await sql.query(
    `insert into cards (card, owner, factory, created_ledger, created_tx, created_at, tracked_by, label)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (card) do update set
       created_ledger = coalesce(cards.created_ledger, excluded.created_ledger),
       created_tx = coalesce(cards.created_tx, excluded.created_tx),
       created_at = coalesce(cards.created_at, excluded.created_at),
       factory = coalesce(cards.factory, excluded.factory)`,
    [
      c.card,
      c.owner,
      c.factory ?? null,
      c.createdLedger ?? null,
      c.createdTx ?? null,
      c.createdAt ?? null,
      c.trackedBy ?? "factory",
      c.label ?? null,
    ],
  );
}

export async function knownCards(sql: SqlClient): Promise<Set<string>> {
  const rows = await sql.query<{ card: string }>("select card from cards");
  return new Set(rows.map((r) => r.card));
}

export async function getCard(sql: SqlClient, card: string): Promise<CardRow | null> {
  const rows = await sql.query<CardRow>("select * from cards where card = $1", [card]);
  return rows[0] ?? null;
}

export async function listCards(sql: SqlClient, owner: string): Promise<CardRow[]> {
  return sql.query<CardRow>(
    "select * from cards where owner = $1 order by created_ledger asc nulls last, card asc",
    [owner],
  );
}

export async function markBackfilled(sql: SqlClient, card: string): Promise<void> {
  await sql.query("update cards set backfilled_at = now() where card = $1", [card]);
}

/** Reads a card's on-chain label (its constructor argument, which no event carries). */
export type ReadLabel = (card: string) => Promise<string | null>;

/**
 * Stores the on-chain label of a card whose row has none yet. A failed read is
 * not an error: the label is cosmetic and the next backfill run retries it.
 */
export async function fillLabel(sql: SqlClient, card: string, readLabel: ReadLabel): Promise<boolean> {
  let label: string | null;
  try {
    label = await readLabel(card);
  } catch {
    return false;
  }
  if (!label) return false;
  const rows = await sql.query<{ card: string }>(
    "update cards set label = $2 where card = $1 and label is null returning card",
    [card, label],
  );
  return rows.length > 0;
}

/**
 * True when the RPC path already stored the on-chain event behind a
 * stellar.expert one. The two sources number the same event differently, so the
 * primary key cannot tell: the event is matched on its transaction, kind and
 * terms (for a payment leg: counterparty and amount). A copy whose tx hash
 * Horizon did not resolve is matched on the ledger alone — the RPC path stores
 * whole ledgers.
 */
async function storedByRpc(
  sql: SqlClient,
  e: IndexedEvent,
  row: { card: string; kind: CardEventKind } | { card: string; direction: "out" | "in"; counterparty: string; amount: string },
): Promise<boolean> {
  if (!e.eventId.startsWith("se:")) return false;
  const rows =
    "kind" in row
      ? await sql.query(
          `select 1 from card_events r
            where r.card = $1 and r.ledger = $2 and r.event_id not like 'se:%'
              and ($3::text is null or r.tx_hash = $3::text) and r.kind = $4 and r.payload = $5::jsonb limit 1`,
          [row.card, e.ledger, e.txHash, row.kind, JSON.stringify(e.payload)],
        )
      : await sql.query(
          `select 1 from payments r
            where r.card = $1 and r.ledger = $2 and r.event_id not like 'se:%'
              and ($3::text is null or r.tx_hash = $3::text)
              and r.direction = $4 and r.counterparty = $5 and r.amount = $6::numeric limit 1`,
          [row.card, e.ledger, e.txHash, row.direction, row.counterparty, row.amount],
        );
  return rows.length > 0;
}

/**
 * Applies normalised events in order. `created` inserts the card (only for the
 * configured factory); card kinds and transfers are stored only for known cards —
 * `known` is updated in place as cards appear, so a card created and funded in the
 * same page is handled. `written` counts the rows actually inserted and `payments`
 * lists the inserted payment rows; re-applied events appear in neither. `signerChanged`
 * lists the cards with a `signer_changed` event, re-applied or not. A stellar.expert
 * event the RPC path already stored is not inserted again (`storedByRpc`).
 */
export async function applyEvents(
  sql: SqlClient,
  events: IndexedEvent[],
  known: Set<string>,
  factory: string,
  opts: { readLabel?: ReadLabel } = {},
): Promise<{ written: number; payments: NewPayment[]; signerChanged: string[] }> {
  let written = 0;
  const signerChanged = new Set<string>();
  const payments: NewPayment[] = [];
  for (const e of events) {
    if (e.kind === "created") {
      if (e.contract !== factory) continue;
      const card = String(e.payload.card);
      await insertCard(sql, {
        card,
        owner: String(e.payload.owner),
        factory,
        createdLedger: e.ledger,
        createdTx: e.txHash,
        createdAt: e.ts,
      });
      if (opts.readLabel) await fillLabel(sql, card, opts.readLabel);
      known.add(card);
      if (await storedByRpc(sql, e, { card, kind: "created" })) continue;
      const ins = await sql.query(
        `insert into card_events (event_id, card, kind, ledger, tx_hash, ts, payload)
         values ($1, $2, 'created', $3, $4, $5, $6) on conflict (event_id) do nothing returning event_id`,
        [e.eventId, card, e.ledger, e.txHash, e.ts, JSON.stringify(e.payload)],
      );
      written += ins.length;
      continue;
    }
    if (e.kind === "transfer") {
      const from = String(e.payload.from);
      const to = String(e.payload.to);
      const legs: Array<["out" | "in", string, string]> = [];
      if (known.has(from)) legs.push(["out", from, to]);
      if (known.has(to)) legs.push(["in", to, from]);
      for (const [direction, card, counterparty] of legs) {
        const eventId = legs.length === 1 ? e.eventId : `${e.eventId}:${direction}`;
        const amount = String(e.payload.amount);
        if (await storedByRpc(sql, e, { card, direction, counterparty, amount })) continue;
        const ins = await sql.query(
          `insert into payments (event_id, card, direction, counterparty, amount, ledger, tx_hash, ts)
           values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (event_id) do nothing returning event_id`,
          [
            eventId,
            card,
            direction,
            counterparty,
            amount,
            e.ledger,
            e.txHash,
            e.ts,
          ],
        );
        written += ins.length;
        if (ins.length > 0) {
          payments.push({
            eventId,
            card,
            direction,
            counterparty,
            amount: BigInt(amount),
            ledger: e.ledger,
            txHash: e.txHash,
            ts: new Date(e.ts),
          });
        }
      }
      continue;
    }
    if (!known.has(e.contract)) continue;
    if (!(await storedByRpc(sql, e, { card: e.contract, kind: e.kind }))) {
      const ins = await sql.query(
        `insert into card_events (event_id, card, kind, ledger, tx_hash, ts, payload)
         values ($1, $2, $3, $4, $5, $6, $7) on conflict (event_id) do nothing returning event_id`,
        [e.eventId, e.contract, e.kind, e.ledger, e.txHash, e.ts, JSON.stringify(e.payload)],
      );
      written += ins.length;
    }
    if (e.kind === "label_changed") {
      await sql.query("update cards set label = $2 where card = $1", [e.contract, String(e.payload.label)]);
    }
    if (e.kind === "signer_changed") signerChanged.add(e.contract);
  }
  return { written, payments, signerChanged: [...signerChanged] };
}

/** Fills in tx hashes for stellar.expert rows once Horizon resolved them. */
export async function setTxHashes(sql: SqlClient, hashes: Array<{ eventId: string; txHash: string }>): Promise<void> {
  for (const h of hashes) {
    await sql.query("update card_events set tx_hash = $2 where event_id = $1 and tx_hash is null", [h.eventId, h.txHash]);
    await sql.query("update payments set tx_hash = $2 where event_id like $1 and tx_hash is null", [`${h.eventId}%`, h.txHash]);
  }
}

export function encodeCursor(ledger: number, id: string): string {
  return `${ledger}:${id}`;
}

export function decodeCursor(cursor: string | null | undefined): { ledger: number; id: string } | null {
  if (!cursor) return null;
  const i = cursor.indexOf(":");
  if (i <= 0) return null;
  const ledger = Number(cursor.slice(0, i));
  if (!Number.isInteger(ledger)) return null;
  return { ledger, id: cursor.slice(i + 1) };
}

const MIXED_CURSOR = /^ts:(\d{4}-\d{2}-\d{2}T[\d:.]+Z):(.+)$/;

/** SQL: `r` is the RPC path's row for the same transaction as `x`, a stellar.expert one (see `storedByRpc`). */
const RPC_TWIN = `r.card = x.card and r.ledger = x.ledger and r.event_id not like 'se:%'
               and (x.tx_hash is null or r.tx_hash = x.tx_hash)`;

/**
 * The on-chain feed of card `$1`: its events plus its payments. An event stored
 * under both id forms is listed once, by its RPC id; the stored rows stay.
 */
const ONCHAIN_ROWS = `
       select x.event_id as id, x.kind, x.ledger, x.tx_hash, x.ts, null::text as amount, null::text as counterparty, x.payload
         from card_events x where x.card = $1
           and not (x.event_id like 'se:%' and exists (
             select 1 from card_events r where ${RPC_TWIN} and r.kind = x.kind and r.payload = x.payload))
       union all
       select x.event_id as id, case when x.direction = 'out' then 'payment' else 'funded' end as kind,
              x.ledger, x.tx_hash, x.ts, x.amount::text, x.counterparty, '{}'::jsonb as payload
         from payments x where x.card = $1
           and not (x.direction = 'out' and x.tx_hash is not null and exists (
             select 1 from card_events w where w.card = $1 and w.kind = 'withdrawn' and w.tx_hash = x.tx_hash))
           and not (x.event_id like 'se:%' and exists (
             select 1 from payments r where ${RPC_TWIN}
               and r.direction = x.direction and r.counterparty = x.counterparty and r.amount = x.amount))`;

interface FeedRow {
  id: string;
  kind: string;
  ledger: number | null;
  tx_hash: string | null;
  ts: string;
  amount: string | null;
  counterparty: string | null;
  payload: Payload | string;
  merchant_name?: string | null;
}

function toActivity(r: FeedRow): ActivityRow {
  return {
    id: r.id,
    kind: r.kind as ActivityRow["kind"],
    ledger: r.ledger,
    txHash: r.tx_hash,
    ts: new Date(r.ts).toISOString(),
    amount: r.amount,
    counterparty: r.counterparty,
    payload: typeof r.payload === "string" ? (JSON.parse(r.payload) as Payload) : r.payload,
    ...(r.kind === "denied" ? { merchantName: r.merchant_name ?? null } : {}),
  };
}

/**
 * Newest first. A `withdrawn` event and its own `out` transfer are both stored;
 * the feed hides that transfer by matching tx hash.
 *
 * By default the feed is on-chain only and keyset-paged on `(ledger, id)`. With
 * `includeDenials` (owner-only: the caller must have checked the session) denial
 * reports are mixed in, and the order and cursor are `(ts, id)`; a `ledger:id`
 * cursor from the on-chain feed is still accepted there.
 */
export async function listActivity(
  sql: SqlClient,
  card: string,
  opts: { limit?: number; cursor?: string | null; includeDenials?: boolean } = {},
): Promise<{ items: ActivityRow[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const rows = opts.includeDenials
    ? await mixedRows(sql, card, opts.cursor, limit + 1)
    : await onchainRows(sql, card, opts.cursor, limit + 1);
  const items = rows.slice(0, limit).map(toActivity);
  const last = items[items.length - 1];
  let nextCursor: string | null = null;
  if (rows.length > limit && last) {
    nextCursor = opts.includeDenials ? `ts:${last.ts}:${last.id}` : encodeCursor(last.ledger as number, last.id);
  }
  return { items, nextCursor };
}

async function onchainRows(sql: SqlClient, card: string, cursor: string | null | undefined, count: number): Promise<FeedRow[]> {
  const c = decodeCursor(cursor);
  return sql.query<FeedRow>(
    `select * from (${ONCHAIN_ROWS}
     ) a
     where ($2::int is null or (a.ledger, a.id) < ($2::int, $3::text))
     order by a.ledger desc, a.id desc
     limit $4`,
    [card, c?.ledger ?? null, c?.id ?? "", count],
  );
}

/** The `(ts, id)` position of a mixed or on-chain cursor; null starts at the top. */
async function mixedPosition(sql: SqlClient, card: string, cursor: string | null | undefined): Promise<{ ts: string; id: string } | null> {
  const mixed = cursor ? MIXED_CURSOR.exec(cursor) : null;
  if (mixed) {
    // Normalised: `Date.parse` rolls over dates such as 30 February, which Postgres rejects,
    // as it does year 0000 and the five-digit year a rollover of 9999 gives.
    const at = new Date(mixed[1]);
    const year = at.getUTCFullYear();
    return year >= 1 && year <= 9999 ? { ts: at.toISOString(), id: mixed[2] } : null;
  }
  const c = decodeCursor(cursor);
  if (!c) return null;
  const rows = await sql.query<{ ts: string }>(
    `select ts from (${ONCHAIN_ROWS}
     ) a where a.id = $2`,
    [card, c.id],
  );
  return rows[0] ? { ts: new Date(rows[0].ts).toISOString(), id: c.id } : null;
}

/** Cursors carry milliseconds, so the mixed feed orders and compares at that precision. */
async function mixedRows(sql: SqlClient, card: string, cursor: string | null | undefined, count: number): Promise<FeedRow[]> {
  const at = await mixedPosition(sql, card, cursor);
  return sql.query<FeedRow>(
    `select * from (
       select o.id, o.kind, o.ledger, o.tx_hash, date_trunc('milliseconds', o.ts) as ts, o.amount, o.counterparty,
              o.payload, null::text as merchant_name
         from (${ONCHAIN_ROWS}
         ) o
       union all
       select 'denial:' || d.id, 'denied', null::int, null::text, date_trunc('milliseconds', d.ts), d.amount::text, d.pay_to,
              jsonb_build_object('reason', d.reason, 'url', d.url, 'agent', d.agent), m.name
         from denials d left join merchant_labels m on m.card = d.card and m.pay_to = d.pay_to
         where d.card = $1
     ) a
     where ($2::timestamptz is null or (a.ts, a.id) < ($2::timestamptz, $3::text))
     order by a.ts desc, a.id desc
     limit $4`,
    [card, at?.ts ?? null, at?.id ?? "", count],
  );
}

/** Folds `merchant_added` / `merchant_removed` in ledger order and joins the labels. */
export async function listMerchants(sql: SqlClient, card: string): Promise<MerchantRow[]> {
  const rows = await sql.query<{ kind: string; ts: string; tx_hash: string | null; payload: Payload | string }>(
    `select kind, ts, tx_hash, payload from card_events
     where card = $1 and kind in ('merchant_added', 'merchant_removed')
     order by ledger asc, event_id asc`,
    [card],
  );
  const labels = await sql.query<{ pay_to: string; name: string; url: string }>(
    "select pay_to, name, url from merchant_labels where card = $1",
    [card],
  );
  const labelOf = new Map(labels.map((l) => [l.pay_to, l]));
  const out = new Map<string, MerchantRow>();
  for (const r of rows) {
    const p = typeof r.payload === "string" ? (JSON.parse(r.payload) as Payload) : r.payload;
    const payTo = String(p.merchant);
    const ts = new Date(r.ts).toISOString();
    if (r.kind === "merchant_added") {
      out.set(payTo, {
        payTo,
        addedAt: ts,
        addedTx: r.tx_hash,
        removedAt: null,
        name: labelOf.get(payTo)?.name ?? null,
        url: labelOf.get(payTo)?.url ?? null,
      });
    } else {
      const m = out.get(payTo);
      if (m) m.removedAt = ts;
    }
  }
  return [...out.values()];
}

export async function upsertLabel(
  sql: SqlClient,
  l: { card: string; payTo: string; name: string; url: string },
): Promise<void> {
  await sql.query(
    `insert into merchant_labels (card, pay_to, name, url, verified_at) values ($1, $2, $3, $4, now())
     on conflict (card, pay_to) do update set name = excluded.name, url = excluded.url, verified_at = now()`,
    [l.card, l.payTo, l.name, l.url],
  );
}

export async function getState(sql: SqlClient): Promise<IndexerState> {
  const rows = await sql.query<IndexerState>("select cursor, last_ledger, last_tick, tick_lock, backfill_done from indexer_state where id = 1");
  return rows[0] ?? { cursor: null, last_ledger: null, last_tick: null, tick_lock: null, backfill_done: false };
}

export async function setCursor(sql: SqlClient, s: { cursor: string | null; lastLedger: number }): Promise<void> {
  await sql.query("update indexer_state set cursor = $1, last_ledger = $2 where id = 1", [s.cursor, s.lastLedger]);
}

export async function markTick(sql: SqlClient): Promise<void> {
  await sql.query("update indexer_state set last_tick = now() where id = 1");
}

/** Takes the tick lock unless another tick holds one younger than `staleAfterMs`. */
export async function tryLock(sql: SqlClient, staleAfterMs = 60_000): Promise<boolean> {
  const rows = await sql.query<{ id: number }>(
    `update indexer_state set tick_lock = now()
     where id = 1 and (tick_lock is null or tick_lock < now() - ($1::int * interval '1 millisecond'))
     returning id`,
    [staleAfterMs],
  );
  return rows.length === 1;
}

export async function unlock(sql: SqlClient): Promise<void> {
  await sql.query("update indexer_state set tick_lock = null where id = 1");
}
