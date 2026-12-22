-- Mooring indexer v1 schema. Idempotent: every statement is CREATE ... IF NOT EXISTS,
-- so `npm run db:migrate` can run on every deploy and the test harness loads it into PGlite.
-- Amounts are USDC base units (7 decimals) kept as numeric(30,0); they are strings in the API.

CREATE TABLE IF NOT EXISTS cards (
  card            text PRIMARY KEY,
  owner           text NOT NULL,
  label           text,
  factory         text,
  created_ledger  integer,
  created_tx      text,
  created_at      timestamptz,
  tracked_by      text NOT NULL DEFAULT 'factory' CHECK (tracked_by IN ('factory', 'manual')),
  backfilled_at   timestamptz
);
CREATE INDEX IF NOT EXISTS cards_owner_idx ON cards (owner);

CREATE TABLE IF NOT EXISTS card_events (
  event_id  text PRIMARY KEY,
  card      text NOT NULL REFERENCES cards (card),
  kind      text NOT NULL,
  ledger    integer NOT NULL,
  tx_hash   text,
  ts        timestamptz NOT NULL,
  payload   jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS card_events_card_ledger_idx ON card_events (card, ledger DESC, event_id DESC);

CREATE TABLE IF NOT EXISTS payments (
  event_id      text PRIMARY KEY,
  card          text NOT NULL REFERENCES cards (card),
  direction     text NOT NULL CHECK (direction IN ('out', 'in')),
  counterparty  text NOT NULL,
  amount        numeric(30,0) NOT NULL,
  ledger        integer NOT NULL,
  tx_hash       text,
  ts            timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS payments_card_ledger_idx ON payments (card, ledger DESC, event_id DESC);

CREATE TABLE IF NOT EXISTS merchant_labels (
  card         text NOT NULL REFERENCES cards (card),
  pay_to       text NOT NULL,
  name         text NOT NULL,
  url          text NOT NULL,
  verified_at  timestamptz NOT NULL,
  PRIMARY KEY (card, pay_to)
);

CREATE TABLE IF NOT EXISTS indexer_state (
  id             integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  cursor         text,
  last_ledger    integer,
  last_tick      timestamptz,
  tick_lock      timestamptz,
  backfill_done  boolean NOT NULL DEFAULT false
);
INSERT INTO indexer_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Week 4: denial reports and alerts (owner-only data).

CREATE TABLE IF NOT EXISTS denials (
  id           text PRIMARY KEY,
  card         text NOT NULL REFERENCES cards (card),
  ts           timestamptz NOT NULL,
  pay_to       text NOT NULL,
  url          text,
  amount       numeric(30,0) NOT NULL,
  reason       text NOT NULL,
  agent        text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS denials_card_ts_idx ON denials (card, ts DESC);

CREATE TABLE IF NOT EXISTS alert_settings (
  card               text PRIMARY KEY REFERENCES cards (card),
  owner              text NOT NULL,
  email              text,
  email_verified_at  timestamptz,
  webhook_url        text,
  webhook_secret     text,
  threshold_amount   numeric(30,0),
  low_balance        numeric(30,0),
  on_denial          boolean NOT NULL DEFAULT true,
  on_budget80        boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS alert_log (
  id          bigserial PRIMARY KEY,
  card        text NOT NULL,
  kind        text NOT NULL,
  dedupe_key  text NOT NULL,
  channel     text NOT NULL CHECK (channel IN ('email', 'webhook')),
  status      text NOT NULL CHECK (status IN ('sent', 'failed', 'skipped')),
  detail      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dedupe_key, channel)
);
CREATE INDEX IF NOT EXISTS alert_log_card_created_idx ON alert_log (card, created_at DESC);
