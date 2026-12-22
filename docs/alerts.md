# Alerts and CSV export

A card owner can be told by e-mail or webhook when a card pays above a threshold, runs low, uses
80 % of its period budget, or when a payment is refused. The feature is part of the web app
(`apps/web/lib/alerts`, `apps/web/lib/auth`) and builds on the [indexer](indexer.md).

## What alerts exist

| Kind | Fires when | One alert per (dedupe key) | Cap |
|---|---|---|---|
| `threshold` | an outgoing payment is at or above "Payment above (USDC)"; withdrawals to the owner are ignored | transaction: `threshold:<tx hash>` | 20 per card per hour |
| `low_balance` | after an outgoing transfer (a withdrawal counts), the balance is below "Balance below (USDC)" | card and UTC day: `low_balance:<card>:<day>` | one per day, by the key |
| `budget80` | after an outgoing transfer, at least 80 % of the period budget is spent ("80 % of period budget" on) | card and period: `budget80:<card>:<period start>` | one per period, by the key |
| `denial` | a refused payment is reported ("Refused payments" on) and its reason is not `unknown` | card, reason, merchant and UTC hour: `denial:<card>:<reason>:<payTo>:<hour>` | 10 per card per hour |
| `test` | the owner clicks "Send test" | each click: `test:<card>:<ms>` | 5 per card per 24 h |

- The three payment kinds (`threshold`, `low_balance`, `budget80`) are evaluated when an indexer
  tick stores new payments. Only payments newer than the first save of the card's alert settings
  count, so importing history never floods an owner.
- `denial` alerts are sent when the report arrives (see [Denial reports](#denial-reports)).
  Refusals by the agent's own guard (`stopped`, `daily_cap`, `total_cap`, `max_per_tx`) are titled
  "Stopped by the agent's local limits".
- Each dedupe key is delivered once per channel.

## Owner setup

A card that is missing from your list can be registered with "Add existing card". Saving alert
settings for a card the indexer does not know yet registers it too, without importing its history.

1. Open the card and choose **Sign in to manage alerts**. Your wallet signs a challenge: a
   transaction with your account as source, sequence number `0`, a five-minute time limit and one
   `manageData` entry (`mooring auth`) that the server can authenticate. No ledger accepts sequence
   number `0`, so the signed transaction can never be submitted; it only proves that you hold the
   key, and the app answers with a 24-hour session cookie.
2. Enter an e-mail address, a webhook URL, or both, plus the thresholds and switches you want, and
   save. Saving replaces all settings; an empty field turns that rule or channel off.
3. **Confirm the e-mail address.** A new address gets one confirmation mail with a link that is
   valid for 24 hours. Nothing is sent to the address until it is confirmed; until then the panel
   shows "Pending confirmation" with a "Resend" button (at most 3 confirmation mails per address per
   day). Changing the address requires a new confirmation.
4. **Copy the webhook secret.** It is returned once: on the first save, and again only if a webhook
   URL is added to settings that had none. The secret itself does not change.
5. **Send test** delivers a `test` alert to every usable channel. The panel lists the latest
   deliveries with their status.

### Webhook

The URL must be `https://` on a public host, without credentials. Each delivery is a `POST` with a
5-second timeout; any 2xx answer counts as sent, and redirects are not followed.

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-Mooring-Event` | the alert kind |
| `X-Mooring-Signature` | `sha256=<hex HMAC-SHA256 of the raw body, keyed with the webhook secret>` |
| `X-Mooring-Delivery` | the dedupe key (non-printable characters replaced by `?`) |

The body:

```json
{
  "id": "threshold:<tx hash>",
  "kind": "threshold",
  "card": "C…",
  "ts": "2026-12-22T10:15:00.000Z",
  "data": { "amount": "2.5", "threshold": "1", "payTo": "G…", "txHash": "…", "ts": "2026-12-22T10:15:00.000Z" },
  "appUrl": "https://app.mooring.live/cards?card=C…"
}
```

`appUrl` opens the app's card list. All values in `data` are strings, amounts in decimal USDC:

| Kind | `data` |
|---|---|
| `threshold` | `amount`, `threshold`, `payTo`, `txHash` (when known), `ts` |
| `low_balance` | `balance`, `limit`, `ts` |
| `budget80` | `spent`, `budget`, `periodStart` (unix seconds), `ts` |
| `denial` | `reason`, `amount`, `payTo`, `url` (when reported), `ts` |
| `test` | `ts` |

Verify the signature over the bytes as received, before parsing them:

```js
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const secret = process.env.MOORING_WEBHOOK_SECRET;

function verify(rawBody, header) {
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const given = Buffer.from(header ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks);
  if (!verify(rawBody, req.headers["x-mooring-signature"])) return res.writeHead(401).end();
  const alert = JSON.parse(rawBody.toString("utf8"));
  console.log(alert.kind, alert.id, alert.data);
  res.writeHead(204).end();
}).listen(8787);
```

`denial` data comes from the agent's report: treat `reason`, `payTo` and `url` as untrusted text.

## Operator setup

**Operator setup order:**

1. Merge the release to `main`.
2. Apply the schema: `npm run db:migrate -w apps/web`.
3. Set `MOORING_AUTH_SECRET`, `RESEND_API_KEY`, `ALERT_FROM_EMAIL` and `NEXT_PUBLIC_APP_URL` in
   Vercel, then redeploy.
4. Add the GitHub repository secret `CRON_SECRET` with the same value as in Vercel.
5. Only then publish the 0.5.0 packages. Their CLI, and the kit and MCP server built on them, report
   denials by default, and a report that arrives before the migration fails with a 500 because the
   `denials` table does not exist.

Alerts need the indexer (`DATABASE_URL`, see [indexer.md](indexer.md#configuration)). Apply the
schema with `npm run db:migrate -w apps/web`; the statements are additive.

Vercel environment variables:

| Variable | Meaning |
|---|---|
| `MOORING_AUTH_SECRET` | At least 32 random bytes (`openssl rand -hex 32`). Signs challenges, sessions and confirmation links. Absent or shorter → `/api/auth/*` and the alert routes answer 503 `alerts_disabled` and the panel is hidden. |
| `RESEND_API_KEY` | [Resend](https://resend.com) API key. Absent → no e-mail is sent or logged; webhooks still work. |
| `ALERT_FROM_EMAIL` | Sender; defaults to `Mooring <alerts@mooring.live>`. |
| `NEXT_PUBLIC_APP_URL` | Public origin used in alert and confirmation links; defaults to `https://app.mooring.live`. Read at build time, so redeploy after changing it. |
| `CRON_SECRET` | Bearer token of `GET /api/indexer/tick`. |

**Sender domain.** Add `mooring.live` as a domain in Resend and create the DNS records its dashboard
lists (DKIM and SPF; DMARC is optional) at the domain's DNS host. Resend delivers from the address
only after it shows the domain as verified.

**Scheduler.** `.github/workflows/indexer-tick.yml` calls the tick every 5 minutes. Add the
repository secret `CRON_SECRET` with the same value as in Vercel; without it every run fails with
401. The repository variable `MOORING_APP_URL` overrides the target. The workflow can also be
started by hand (`workflow_dispatch`).

## Denial reports

A refused payment never reaches the chain, so the only record is the agent's signed receipt. Agents
send it to `POST /api/cards/:card/denials`: the card, the agent's public key, the merchant, asset,
amount, network, protocol, the seller URL without query string or fragment, the reason, timestamp,
receipt id and signature. No request body, headers or secret keys are sent. The exact field list is
in [x402-integration.md](x402-integration.md#what-a-denial-report-contains).

| Sender | Default | Opt out |
|---|---|---|
| CLI (`mooring pay`) | on | `--no-report` or `MOORING_REPORT_DENIALS=0` |
| Agent kit (`create-mooring-agent`) | on | `MOORING_REPORT_DENIALS=0` |
| MCP server | on | `MOORING_REPORT_DENIALS=0` |
| Library `pay()` | off | pass `report` to turn it on |

The CLI and the kit report to `https://app.mooring.live`; the MCP server honours `MOORING_APP_URL`.

The endpoint takes no account. It accepts a report only when the signature is valid, the receipt is
for this card with status `denied`, its timestamp is within 10 minutes of the server's, the indexer
knows the card, and the signing agent is the card's current signer. The signer is cached for up to
60 s, and a report whose key does not match the cached signer triggers a fresh read. A rotation
therefore takes effect immediately for the new key; the old key is refused once the cache sees the
new signer, or within 60 s.

| Answer | Meaning |
|---|---|
| `200 { "stored": true }` | stored; `false` means this receipt id was already stored |
| `400 invalid_card` / `malformed` | not a card address, or not a well-formed denied receipt (`payTo` and `asset` must be Stellar addresses) |
| `403 bad_signature` / `wrong_card` / `not_signer` | the receipt is not acceptable for this card |
| `404 unknown_card` | the indexer does not know the card |
| `413 too_large` | body over 8 KiB |
| `422 stale` | timestamp outside the 10-minute window |
| `429 rate_limited` | over 60 requests per minute from one IP |
| `503 no_database` / `chain_unavailable` | the indexer is off, or the signer could not be read |

The client sends the report once, with a 3 s timeout, and ignores failures.

## Route limits

| Routes | Limit per IP | Caching |
|---|---|---|
| `/api/cards/:card/alerts`, `…/alerts/test`, `…/alerts/log`, `/api/alerts/confirm` | 60 requests per minute, shared | `no-store` |
| `/api/auth/*` | 30 requests per minute, shared | `no-store` |
| `POST /api/cards/:card/denials` | 60 requests per minute | `no-store` |

Over the limit the answer is `429 rate_limited` with `Retry-After: 60`. Counters are kept per server
instance.

## CSV export

`GET /api/cards/:card/activity.csv`, or **Export CSV** in the card's Activity section, downloads
`mooring-<first 8 of the card>-activity.csv` with the columns
`ts,kind,amount_usdc,counterparty,merchant_name,tx_hash,ledger,details`: oldest first, UTC ISO
timestamps, decimal USDC, RFC 4180 quoting. A cell that a spreadsheet would read as a formula is
prefixed with `'`. It holds up to 5 000 rows; a longer history keeps the **newest** 5 000. Anyone
who knows the card address can download the on-chain rows; `denied` rows are included only for the
signed-in owner.

The agent's own record of its attempts is exported separately with
`mooring receipts export --csv` (see [Receipts](x402-integration.md#receipts)).

## Limits

- **No retries.** A failed delivery stays `failed` in the log and is not sent again.
- **Caps.** The hourly caps and daily limits above drop the excess; dropped alerts are not queued.
  The activity feed keeps every reported refusal, but a capped alert writes no delivery-log row.
- **Delivery budget.** One tick's batch of payment alerts stops starting new deliveries after 20 s;
  the rest are dropped and counted in the server log.
- **Latency.** Refusal alerts are immediate. Payment alerts wait for the next tick: a page view, or
  the 5-minute schedule, which GitHub may delay by minutes.
- **A failed card read** during evaluation skips `low_balance` and `budget80` for that batch;
  `threshold` alerts are still sent.
- **The confirmation link is a plain `GET`**, so a mail scanner that follows links confirms the
  address.
- **The confirmation token travels in the query of that `GET`**, so it appears in access logs. It is
  valid for 24 hours and can only confirm that one address for that one card.
- **Sessions are stateless.** Logging out clears the browser's cookie; a copied cookie stays valid
  until it expires. The signature is checked against the account's master key only.

## Privacy

Denial reports, alert settings and the delivery log are **owner-only**: they need a session for the
card's owner. Anonymous readers of the activity feed and the CSV get on-chain data only, as before.
The webhook secret is never returned by a read. E-mail failures are shown to the owner as an HTTP
status, "timeout" or "send failed", without the provider's message.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The alerts panel is missing | `MOORING_AUTH_SECRET` is unset or shorter than 32 bytes. |
| "Pending confirmation" stays | Check the spam folder, that the Resend domain is verified and `RESEND_API_KEY` is set, then use "Resend" (3 per address per day). |
| "Webhook host is private or unreachable" (`private_webhook`) | The host is private, **cannot be resolved**, or its DNS lookup takes longer than 5 s. Use a publicly reachable `https://` URL. |
| `invalid_webhook` | Not an `https://` URL, carries credentials, or is longer than 2 048 characters. |
| `503 chain_unavailable` | The database or the Soroban RPC could not be read; the server log says which. |
| `415 unsupported_media_type` | Send `Content-Type: application/json` (required on the settings `PUT`, the test, verify and logout requests, even without a body). |
| "Send test" delivers nothing | No channel is usable: nothing saved, the address is unconfirmed, or there is no Resend key and no webhook. |
| Alerts arrive late | The 5-minute schedule may lag, and read-time ticks fire only on page views. Check the `indexer-tick` workflow runs. |
| No refusal alerts | See the list below. |

A refusal alert can be missing because:

- the "Refused payments" switch is off;
- the agent opted out, or it calls the library's `pay()` without `report`;
- the agent's key is not the card's current signer, its clock is off by more than 10 minutes, or the
  card is not indexed;
- the same card, reason and merchant already alerted in this UTC hour;
- the cap of 10 refusal alerts per card per hour is reached;
- many agents behind one egress IP share the limit of 60 reports per minute. The client ignores the
  429, so the excess is lost silently.

For local development, `MOORING_RESOLVER_ALLOW_LOCAL=1` also allows `http://` and private webhook
hosts. Never set it on Vercel.
