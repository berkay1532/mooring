# Week 4 design: MCP server + skill, alerts + CSV export, pubnet behind a flag

**Sprint:** SCF Instaward #2, second month, week 4 (SOW §4.1 D1(c), D2(c), D3(c); §5 "Week 4";
§6.1 evidence rows). Written 2026-12-22 after W3 closed (PRs #30–#32).

**Intent.** Finish the second-month scope: (1) an agent gets a budgeted Mooring card as a native
tool in Claude Code and similar agents through `@mooring-live/mcp` plus a `mooring` skill; (2) an
owner is told, by e-mail or webhook, when a card refuses a payment, runs low, pays above a
threshold or passes 80 % of its period budget, and can export a card's activity as CSV; (3) the
client, CLI, kit and app can be pointed at `stellar:pubnet` behind an explicit flag, a
simulation-only preflight reports fees and flow against the pubnet facilitator, and a mainnet
runbook draft exists. Mooring is a production product, not a demo; every shipped path has tests
and a runbook.

**Goals.** The three deliverables above, with testnet evidence for each, in three PRs
(D: MCP + skill, E: alerts + CSV, F: pubnet + preflight + runbook + backlog + evidence).

**Non-goals.** Audit, real mainnet deployment (no pubnet factory; cards cannot be created on
pubnet), merchant-side features, recurring billing, passkey signer, MPP channels, cross-chain,
`.well-known/x402` discovery on the seller (not in the SOW; stays in the backlog), SMS/push
alerts, multi-user accounts or passwords in the web app.

**Anti-goals.** An MCP `pay` tool that can be talked into signing without the local guard; an alert
system that needs the owner's e-mail password or a login database; a "mainnet mode" that quietly
works without the flag; any secret printed by any tool.

## 0. Constraints carried from the repo

- Repo language English; branch → PR → CI green → merge; never push `main`; never force-push.
- Commit trailer `Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>`; PR bodies end with the
  Claude Code attribution line.
- `@stellar/stellar-sdk` 17.4.0 pinned everywhere; `@x402/*` 2.32.0; `mppx` 0.22.1; Node ≥ 20 in
  packages, ≥ 22.20 for `npx skills`.
- Secrets only via env; never in output, logs, receipts, alerts or tests.
- The web app has no server-side identity today; `apps/web` must keep working with no
  `DATABASE_URL` (features degrade, nothing crashes).
- Packages build with `tsc`, test with vitest; the web with Next 15 + Playwright.
- `NEXT_PUBLIC_*` reads must be literal `process.env.NEXT_PUBLIC_X` expressions (test-enforced).

Versions after this week (none published yet; the owner publishes with OTP):
`@mooring-live/x402-client` **0.5.0**, `@mooring-live/cli` **0.5.0**, `create-mooring-agent`
**0.2.0** (template dep `^0.5.0`), `@mooring-live/mcp` **0.1.0**. The 0.4.0 line is skipped on
npm (it was never published).

## 1. D1(c) — `@mooring-live/mcp` and the `mooring` skill

### 1.1 Package

`packages/mcp`, name `@mooring-live/mcp`, version 0.1.0, bin `mooring-mcp`, ESM, Node ≥ 20.
Dependencies: `@modelcontextprotocol/server` ^2.6 (the current stable MCP TypeScript SDK line;
Claude Code ≥ 2.1.323 runs the 2.x runtime), `zod` ^4, `@mooring-live/x402-client` (workspace,
0.5.0), `@stellar/stellar-sdk` 17.4.0. Dev: `@modelcontextprotocol/client` for the stdio smoke
test, vitest.

Transport: stdio only. Nothing is ever written to stdout except the protocol; diagnostics go to
stderr (`console.error`) and to MCP logging messages.

Config is env only (the MCP host passes env):

| Env | Required | Meaning |
|---|---|---|
| `MOORING_CARD` | yes | card address (C…) |
| `MOORING_AGENT_SECRET` | for `pay` | agent key (S…); `card_status`, `list_services`, `explain_denial` work without it |
| `MOORING_NETWORK` | no | `stellar:testnet` (default) or `stellar:pubnet` (needs `MOORING_ALLOW_PUBNET=1`, see §3) |
| `MOORING_RPC_URL` | pubnet | RPC URL (required on pubnet) |
| `MOORING_APP_URL` | no | default `https://app.mooring.live` (directory, allow links, denial reports) |
| `MOORING_HOME` | no | guard/receipt state dir (default `~/.mooring`, shared with the CLI and kit) |
| `MOORING_DAILY_CAP` / `MOORING_TOTAL_CAP` / `MOORING_MAX_PER_TX` | no | local guard caps in USDC; **default daily cap 1 USDC** when unset (same default as the kit) |
| `MOORING_REPORT_DENIALS` | no | `0` disables denial reports to the app (§2.2); default on |

Startup validates the card address and the secret's shape (never echoes either); a bad config
fails fast with a one-line stderr message and exit 1.

### 1.2 Tools

All tools return `structuredContent` plus a short text rendering. Refusals are **results**, not
protocol errors: `isError: true` with a structured `denial` object, so the agent can read and
explain them. Amounts are decimal USDC strings (`"0.001"`), never base units, in every output.

`list_services({ query?: string, limit?: number = 20 })`
: Reads `${MOORING_APP_URL}/api/directory?network=<net>` and returns the payable entries for the
  card's network, filtered by `query` on name/host/tags, with `allowed: boolean` from the card's
  on-chain allowlist when it can be read (else omitted). Fields: `name, url, host, price, protocol
  ("x402"|"mpp"), payTo, kind ("http"|"mcp"), method?, allowed?, source, payable` (`payable:
  false` for `kind: "mcp"` entries, which `pay` cannot call). Empty directory or unreachable
  app → `services: []` plus a `note`.

`card_status({})`
: On-chain `readCardInfo` + `readMerchants` merged with the local guard snapshot. Output: `card,
  label, network, state ("active"|"frozen"|"cancelled"), expiresAt (ISO|null), balance,
  period: { budget, spent, remaining, resetsAt }, maxPerTx, merchants: [{ payTo, name? }],
  guard: { stopped, dailyCap, dailySpent, totalCap, totalSpent, maxPerTx },
  recentReceipts: [{ id, ts, status, amount, payTo, url?, txHash?, reason? }] (last 5, no `sig`),
  appUrl`. Merchant names come from the directory match on `payTo` when available.

`pay({ url: string, method?: "GET"|"POST" = "GET", body?: string, headers?: Record<string,string> })`
: Runs the client's `pay()` with the file guard and `onReceipt → appendReceipt`. Success:
  `{ ok: true, protocol, amount, payTo, txHash, status, contentType, body, receiptId }` where
  `body` is the response text truncated to 16 KiB (`truncated: true` when cut). Refusal
  (`GuardDenied`, `CardPolicyDenied`, `PaymentError`): `{ ok: false, denial: Explanation }`
  (§1.3) with `isError: true`. A response that was not a 402 at all is returned as a success with
  `protocol: "none"` and no settlement. Transport failures: `isError` with
  `{ ok: false, error: "transport", message }`. The secret never appears in any field.

`explain_denial({ code?: string, text?: string })`
: Pure function over the client's `explainDenial`: given a denial code (`not_allowlisted`,
  `over_budget`, …, guard reasons, `seller_refused`, `agent_unfunded`, `sequence_conflict`,
  `unconfirmed`, `pubnet_locked`, `rpc_required`) or free error text, returns the `Explanation`.

### 1.3 `explainDenial` in the client

New `packages/x402-client/src/explain.ts`, exported from the index:

```ts
export type Explanation = {
  code: string;            // DenialReason | GuardReason | "seller_refused" | "agent_unfunded" | "sequence_conflict" | "unconfirmed" | "not_payable" | "pubnet_locked" | "rpc_required" | "unknown"
  stage?: DenialStage | "guard" | "seller" | "network";
  title: string;           // one line, e.g. "Merchant not on the card's allowlist"
  cause: string;           // one or two sentences for a reader who knows what a card is
  fix: string;             // what the owner or agent does next
  fixUrl?: string;         // e.g. allowMerchantUrl(appUrl, card, payTo, url) for not_allowlisted
  retry: "never" | "after_owner_action" | "later" | "now";
};
export function explainDenial(input: Error | { code: string; card?: string; merchant?: DeniedMerchant; appUrl?: string; detail?: string }): Explanation;
```

`explainDenial(err)` accepts `CardPolicyDenied`, `GuardDenied`, `PaymentError` and plain
`Error`s (text classified with the existing `cardDenialFromText` / `classifySellerRefusal`). The
CLI's `pay` error output switches to `explainDenial` for its human line (same exit codes).

### 1.4 Skill

`skills/mooring/SKILL.md` (frontmatter `name: mooring`, `description`), discoverable by
`npx skills add berkay1532/mooring --skill mooring -a claude-code` and listed on skills.sh through
installs (there is no submission step). Content: when to use (an agent must pay an x402/MPP API
from a budgeted card), setup (`claude mcp add --env MOORING_CARD=… --env MOORING_AGENT_SECRET=…
--transport stdio mooring -- npx -y @mooring-live/mcp`, and the `.mcp.json` form with `${VAR}`
expansion), the tool flow (`card_status` → `list_services` → `pay` → on refusal `explain_denial`
and stop), rules (never ask the user to paste the agent secret into chat; never retry a
`retry: "never"` denial; after two refusals in a row stop and report; respect the local caps; the
owner approves allowlist changes in the app), and the denial table. A `README.md` in the package
repeats the setup. The repo also gets a `.mcp.json.example` (not `.mcp.json`).

### 1.5 Tests

- Unit (vitest, injected deps `createMooringTools(deps)`): each tool's happy path, `pay` mapping of
  all three error classes to `denial` results, body truncation, missing secret → `pay` returns a
  `config` error while other tools work, pubnet without flag → `pubnet_locked`.
- `explain.test.ts` in the client: one row per code, `fixUrl` for `not_allowlisted`.
- Stdio smoke: spawn the built bin with a fake card/secret env and `MOORING_APP_URL` pointing at a
  local fixture server; `tools/list` returns the four tools; `explain_denial` round-trips.

## 2. D2(c) — alerts and CSV export

### 2.1 What exists and what does not

Payments, funding, owner actions and policy changes are in the indexer. **Refusals never reach
the chain** (precheck/simulate/verify happen before a transaction exists), so the only record of a
denial is the agent's signed receipt. The app has no owner identity server-side; the wallet
adapter has `signTransaction` only.

### 2.2 Denial reports (client → app)

Agents that pay with Mooring send their **denied receipts** to the app. The receipt is already
signed by the agent key, so the app can verify it without an account.

- Client: `PayOptions.report?: { url?: string; fetch?: typeof fetch } | false`. When set and a
  receipt with `status: "denied"` is produced, `pay()` POSTs it to
  `${url ?? appUrl}/api/cards/<card>/denials` with a 3 s timeout, fire-and-forget; failures are
  swallowed (optional `onReportError`). **Library default: off.** CLI, kit and MCP default **on**,
  disabled by `MOORING_REPORT_DENIALS=0` / `--no-report`; READMEs say what is sent (the receipt:
  card, agent address, payTo, amount, seller URL, reason; no body, no headers).
- Endpoint `POST /api/cards/[card]/denials`: body is a `Receipt`; checks `verifyReceipt`,
  `receipt.card === card`, `status === "denied"`, `ts` within ±10 min, and that `receipt.agent`
  is the card's current signer (`readInfo(card).signer`, cached 60 s). Stores into `denials`,
  deduped by receipt id, then evaluates alerts (§2.5). 60 req/min per IP. Returns
  `{ stored: boolean }`.
- Table `denials(id text PK, card text FK, ts timestamptz, pay_to text, url text, amount
  numeric(30,0), reason text, agent text, received_at timestamptz)`.
- Denials are **owner-only**: the activity API and the CSV include `kind: "denied"` rows
  (reason, merchant, amount; `id` = `denial:<receipt id>`, `ledger` null, sorted by `ts`, cursor
  extended to `ts:id` for mixed pages) only when the request carries an owner session (§2.3) for
  the card's owner. Anonymous readers see the on-chain feed exactly as today. Guard refusals
  (`stopped`, `daily_cap`, `total_cap`, `max_per_tx`) are stored and shown as "stopped by the
  agent's local limits"; `unknown` (e.g. an RPC outage during precheck) is stored but never
  alerted.

### 2.3 Owner session (challenge transaction)

Alert settings are owner-only. Proof of ownership uses the wallet's existing `signTransaction`
with a SEP-10-style challenge that can never be submitted:

1. `POST /api/auth/challenge { owner }` → `{ xdr, expiresAt }`: a transaction with source =
   `owner`, sequence `0`, fee 100, timebounds now..+5 min, one `manageData` op
   `mooring auth` = 64 bytes: 32 random nonce bytes + 32 bytes `HMAC-SHA256(MOORING_AUTH_SECRET,
   owner|nonce|maxTime)`, `memo` text `mooring.live`; the server stays stateless.
2. The browser signs it with the connected wallet (Freighter or the mock adapter).
3. `POST /api/auth/verify { xdr }` (when `NEXT_PUBLIC_WALLET=mock` the route accepts an unsigned
   challenge for the mock address only — the mock adapter cannot sign — and a test asserts the
   bypass is inert otherwise) → sets an `HttpOnly; Secure; SameSite=Lax` cookie
   `mooring_owner` = HMAC-signed `{ owner, exp: +24 h }`, after checking: source == owner,
   sequence 0, the op and nonce are ours and unexpired, the owner's signature verifies.
4. Owner-only routes read the cookie; a card belongs to the session when `cards.owner` (indexer)
   or `readInfo(card).owner` equals the session owner.

Env `MOORING_AUTH_SECRET` (≥ 32 bytes). Missing → auth and alert routes answer 503
`alerts_disabled` and the UI hides the section. `GET /api/auth/session` → `{ owner | null }`;
`POST /api/auth/logout`.

### 2.4 Settings

Table `alert_settings(card text PK, owner text, email text, webhook_url text, webhook_secret text,
threshold_amount numeric(30,0), low_balance numeric(30,0), on_denial boolean, on_budget80
boolean, created_at, updated_at)`. Routes (owner session required):
`GET/PUT /api/cards/[card]/alerts` (PUT body: `email?, webhookUrl?, thresholdUsdc?,
lowBalanceUsdc?, onDenial, onBudget80`; the webhook secret is generated server-side on first
save and returned **once** in the PUT response), `POST /api/cards/[card]/alerts/test` (sends a
`test` alert to the configured channels), `GET /api/cards/[card]/alerts/log?limit=20`.
Validation: e-mail syntax; webhook must be `https://` and pass the resolver's private-address
guard (SSRF; http and private hosts allowed only with `MOORING_RESOLVER_ALLOW_LOCAL=1`); amounts
7-decimal USDC. **E-mail confirmation:** saving a new address sends one confirmation mail with a
stateless HMAC token link (`GET /api/alerts/confirm?token=…`, 24 h); alerts go to the address only
after `email_verified_at` is set; the UI shows "pending confirmation" with a resend button
(rate-limited: 3 confirmation mails per address per day, 5 test alerts per card per day).

### 2.5 Evaluation and delivery

`apps/web/lib/alerts/evaluate.ts` runs (a) in the tick after `applyEvents` for every card with
a new outgoing payment (`applyEvents` returns the inserted payments) and (b) in the denials
endpoint. Rules and dedupe keys (`alert_log.dedupe_key` UNIQUE):

| Kind | Fires when | Key |
|---|---|---|
| `threshold` | an outgoing payment ≥ `threshold_amount` | `threshold:<tx_hash>` |
| `low_balance` | after an outgoing payment, `info().balance < low_balance` | `low_balance:<card>:<UTC day>` |
| `budget80` | `info().period.spent × 10 ≥ period_amount × 8` | `budget80:<card>:<period.start>` |
| `denial` | a stored denial and `on_denial` | `denial:<card>:<reason>:<payTo>:<UTC hour>` |
| `test` | owner clicks "Send test" | `test:<card>:<ts>` |

`info()` is read from the chain once per card per evaluation (the contract rolls the period
itself). Delivery: `lib/alerts/email.ts` (Resend REST, `RESEND_API_KEY`, `ALERT_FROM_EMAIL`
default `Mooring <alerts@mooring.live>`, text + minimal HTML, subject
`[Mooring] <title> — <card label or short address>`), `lib/alerts/webhook.ts` (POST JSON
`{ id, kind, card, ts, data, appUrl }`, headers `X-Mooring-Event`, `X-Mooring-Signature:
sha256=<hex HMAC of the raw body with webhook_secret>`, 5 s timeout). Each delivery writes an
`alert_log(id bigserial, card, kind, dedupe_key, channel ('email'|'webhook'), status
('sent'|'failed'|'skipped'), detail, created_at)` row, UNIQUE `(dedupe_key, channel)`. Only
payments newer than the settings row's `created_at` are evaluated (indexer catch-up never floods
an owner); owner withdrawals (stored as `out` payments whose counterparty is the owner) never
trigger `threshold`. Delivery runs after the HTTP response (`after()` from `next/server`) so the
client's 3 s report timeout and the 5 s webhook timeout do not stack. No retries in v1; failures are visible in
the log. Delivery never blocks or fails the tick (errors caught, logged).

Latency: read-time ticks and the daily Vercel cron stay; a GitHub Actions schedule
`.github/workflows/indexer-tick.yml` (`*/5 * * * *`) calls
`GET https://app.mooring.live/api/indexer/tick` with `Authorization: Bearer ${{ secrets.CRON_SECRET }}`
(owner adds the repo secret). Denial alerts are immediate (sent in the report request).

### 2.6 CSV export

`GET /api/cards/[card]/activity.csv` → `text/csv; charset=utf-8`,
`Content-Disposition: attachment; filename="mooring-<first 8 of card>-activity.csv"`, header
`ts,kind,amount_usdc,counterparty,merchant_name,tx_hash,ledger,details`, rows oldest-first, up to
5 000 (pages `listActivity` internally), denials included, RFC 4180 quoting, UTC ISO timestamps,
amounts as decimal USDC. Public like the activity API. UI: "Export CSV" link in the
`ActivitySection` header. The CLI already exports the agent's receipts; the two are documented
side by side.

### 2.7 UI

`components/cards/AlertsSection.tsx` in the right column after `AgentSection`:
- hidden when `/api/auth/session` answers 503;
- "Sign in to manage alerts" (challenge → `signTransaction` → verify) when no session;
- form: e-mail, webhook URL, "payment above (USDC)", "balance below (USDC)", toggles "refused
  payments", "80 % of period budget"; Save; "Send test"; webhook secret shown once after the
  first save with a copy button; last 5 log rows ("sent · e-mail · 2 min ago").
- Activity feed: `denied` rows rendered with the reason and the merchant (red pill "Refused").

Playwright: the mock wallet adapter signs the challenge; API routes stubbed.

### 2.8 Tests

- PGlite: schema additions idempotent; `insertDenial` dedupe; `listActivity` merge order; CSV
  route (quoting, header, limit); evaluate rules and dedupe keys; senders with a fake `fetch`
  (payload shape, HMAC, timeout handling, log rows).
- Auth: challenge shape (seq 0, op, timebounds), verify rejects wrong source / expired / bad
  signature / tampered nonce; cookie HMAC; session route.
- Denials endpoint: rejects bad signature, wrong card, stale ts, non-signer agent; stores once.
- Client: `report` posts exactly once on denial, never on settled, swallows failures.
- UI unit: AlertsSection states; ActivitySection denied row; e2e `alerts.spec.ts`.

## 3. D3(c) — pubnet behind a flag, preflight, runbook

### 3.1 Network gate (client)

`packages/x402-client/src/network.ts`:

```ts
export const USDC_BY_NETWORK: Record<StellarNetwork, string>; // testnet CBIELTK…, pubnet CCW67…
export const FACILITATOR_BY_NETWORK: Record<StellarNetwork, string>; // OZ testnet / https://channels.openzeppelin.com/x402
export type NetworkConfig = { network: StellarNetwork; passphrase: string; rpcUrl: string; usdc: string; facilitatorUrl: string; explorerBase: string };
export function resolveNetwork(input: { network?: string; rpcUrl?: string; allowPubnet?: boolean }, env?: Record<string, string | undefined>): NetworkConfig;
```

Rules: unknown network → `invalid_network`; `stellar:pubnet` without `allowPubnet` (or
`MOORING_ALLOW_PUBNET=1` in `env`) → `PubnetLocked` error with code `pubnet_locked` and message
"stellar:pubnet is behind a flag until the audit: set MOORING_ALLOW_PUBNET=1. There is no Mooring
factory on pubnet; cards cannot be created there yet."; pubnet without `rpcUrl` → `rpc_required`
("stellar:pubnet needs an RPC URL (--rpc or MOORING_RPC_URL); pick a provider from
developers.stellar.org/docs/data/apis/rpc/providers"). `pay()`, `readCardInfo` callers in the
CLI/kit/MCP, and `createCard` go through `resolveNetwork`; `KNOWN_DEPLOYMENTS` stays
testnet-only (factory/wasm) and `deploymentFor` keeps its message.

### 3.2 CLI

- `--network stellar:pubnet` on every command goes through the gate; `MOORING_ALLOW_PUBNET=1`
  env or `--allow-pubnet` flag.
- New `mooring preflight [--network] [--rpc] [--card <C…>] [--merchant <G…|C…>] [--amount <USDC>]
  [--facilitator <url>] [--json]`: **never submits anything**. Report sections:
  1. chain: `getHealth`, `getLatestLedger` (sequence, protocol version), `getFeeStats`
     (soroban inclusion fee p50/p90/max);
  2. asset: USDC SAC address for the network, `name/symbol/decimals` read by simulating the
     SAC's read functions from a throwaway keypair as source;
  3. facilitator: `GET <facilitator>/supported` (with `OZ_API_KEY` as Bearer when set, to the OpenZeppelin origin only): lists
     kinds for the network or reports `401 (API key required)`; reachability and latency;
  4. flow (when `--card` is given): `readCardInfo` + `readMerchants`, `precheck` of
     `--merchant/--amount`, then `buildCardTransfer` + `simulateTransaction`. Without an agent
     key the flow is labelled **unsigned** (`__check_auth` does not run, so no card refusal can be
     observed, and `minResourceFee` includes nonce rent, so it is not a fee estimate). With
     `--agent-secret-env <NAME>` (default `AGENT_SECRET` when the variable is set) the entries are
     signed with `signCardAuthEntries` and simulated again with enforcement, still never
     submitted: the report then carries the enforcing `minResourceFee`, the auth entries' signers
     (the card as the single signer), the classified refusal if the card denies (`explainDenial`),
     and `fee estimate = inclusion p50 + resource fee` in stroops and XLM, comparable with the
     testnet measurements. Without `--card` on pubnet: "no Mooring card on pubnet (factory not
     deployed); flow check skipped" and the testnet-measured card-paid fees (33 926 / 49 380
     stroops) are quoted for comparison.
  A facilitator `401` counts as reachable (key required), not as a failure. Human output is a
  short Markdown report; `--json` emits the same as JSON. Exit 0 when every
  attempted section succeeds, 1 otherwise (a card refusal in the flow section is reported, not
  an exit-1 failure).

### 3.3 Kit and web

- Kit: `--network stellar:pubnet` accepted when `MOORING_ALLOW_PUBNET=1`, else the lock message;
  template `config.ts` pubnet branches become live (require `MOORING_RPC_URL`, `Networks.PUBLIC`,
  explorer `public`), template `.env.example` documents both flags; kit 0.2.0.
- Web: `lib/config.ts` validates `NEXT_PUBLIC_STELLAR_NETWORK` against the two values; pubnet
  without `NEXT_PUBLIC_ALLOW_PUBNET=1` falls back to the **whole** testnet set (network, RPC,
  passphrase, factory, USDC) and sets `config.networkWarning`; with the flag,
  `NEXT_PUBLIC_FACTORY_ADDRESS` may be empty → `components/layout/NetworkBanner.tsx` shows
  "Pubnet build — Mooring's factory is not deployed on mainnet yet; cards cannot be created here",
  the wizard's create step is disabled, and the indexer handlers answer 503 `no_factory` (the
  runbook lists wiring the indexer to the pubnet factory as a deploy step).
- Seller: already network-agnostic; `docs/seller.md` gets a pubnet env row.

### 3.4 Runbook draft

`docs/mainnet-runbook.md`: prerequisites (audit report, fixes merged, tagged release), accounts
and custody (deployer, factory admin none, agent keys), deploy order (card WASM upload → factory
deploy → `KNOWN_DEPLOYMENTS["stellar:pubnet"]` → app env → indexer backfill from the factory's
first ledger), RPC provider choice, facilitator and OZ key, USDC SAC, fee budget (from preflight),
verification (preflight on pubnet with a real card, first 0.001 USDC payment, denial
`not_allowlisted` observed), monitoring (indexer, alerts, 5-min tick), rollback (flag off, DNS,
packages), and a go/no-go checklist. Appendix: the preflight reports captured this week.

### 3.5 W3 backlog batch (quality)

Included in PR F as one task: T10b classification branch tests, T6 stale-lock race (re-check the
lock owner after the stale takeover), T7 `sequence_conflict` retry only when the seller answered a 402 carrying the
bad-sequence text (our seller's `transaction rejected by the network: tx_bad_seq`); a 5xx with that
text is `unconfirmed` and counts as spent, seller skip-rule aligned with the narrowed upstream rule (skip
only the payer's own auth entry).

## 4. Docs, evidence, release

- `docs/mcp.md` (setup, tools, denial table, security notes), `docs/alerts.md` (owner guide +
  runbook: env, Resend domain, GitHub secret, webhook verification snippet), `docs/mainnet-runbook.md`,
  `docs/x402-integration.md` (report option, `explainDenial`, `preflight`), `docs/web-app.md`
  (alerts, CSV, denied rows, pubnet banner), `docs/indexer.md` (denials table, 5-min schedule),
  `docs/seller.md` (pubnet row), README (MCP quickstart block), `CLAUDE.md` progress,
  `docs/instaward-evidence.md` second-month section mapping SOW §6.1 rows to hashes, files and
  screenshots, `docs/loom-script.md` (3-minute script the owner records: zero → card → MCP
  payment from Claude Code → alert e-mail).
- Evidence (testnet, `docs/testnet.md` "Week 4"): MCP payment hash made through the stdio
  server (plus the owner's Claude Code run for the Loom), `explain_denial` output for a
  not-allowlisted merchant, alert e-mail screenshot for a refused payment and a threshold
  payment, webhook delivery log row, CSV file, preflight reports (testnet with the cli card;
  pubnet chain/asset/facilitator sections against a public mainnet RPC), pubnet lock message.
- Owner steps (cannot be done by the agent): Vercel env `MOORING_AUTH_SECRET`, `RESEND_API_KEY`,
  `ALERT_FROM_EMAIL` (Resend account + `mooring.live` domain verification or the Resend test
  sender), GitHub secret `CRON_SECRET`, `npm publish` of the four packages, the W3 leftovers
  (seller Vercel project + `api.mooring.live` CNAME, upstream PR click), Loom recording.

## 5. Decisions made without the owner (for the closing report)

1. MCP SDK v2 (`@modelcontextprotocol/server`) over v1 — current stable line, zod 4.
2. Four tools exactly as the SOW names them; receipts are read through `card_status`, not a fifth tool.
3. Refusals are tool results with `isError`, not thrown protocol errors.
4. Denial alerts come from signed receipt reports; library default off, CLI/kit/MCP default on with an opt-out.
5. Owner proof = SEP-10-style challenge transaction signed with the existing `signTransaction`; 24 h cookie; one new secret.
6. E-mail via Resend REST with plain `fetch` (no SDK dependency); webhook HMAC-SHA256.
7. Alert latency via a 5-minute GitHub Actions schedule (Hobby cron is daily).
8. Pubnet requires both the flag and an explicit RPC URL; no pubnet factory; the app shows a banner instead of failing.
9. Preflight is simulation-only and says so; on pubnet the flow section is skipped honestly.
10. `.well-known/x402` stays deferred (not in the SOW); the W3 backlog quality items ship in PR F.
11. Versions: client/CLI 0.5.0, kit 0.2.0, MCP 0.1.0; 0.4.0 never published.

## 6. Builder-check rulings (2026-12-22)

An independent reader of this document raised seven questions; the answers are folded into the
sections above and listed here for the owner:

1. T7 was written backwards; fixed: retry on a 402 with the bad-sequence text, 5xx → unconfirmed.
2. Preflight may sign auth entries with an optional agent key for an enforcing simulation; unsigned runs are labelled `unsigned` and carry no fee estimate.
3. Denials are owner-only in the feed and CSV (session required); anonymous readers see on-chain data only.
4. Alert e-mail addresses must be confirmed (stateless token) before anything else is sent to them; tests and confirmations are rate-limited.
5. Order: PR D (MCP) → PR E (alerts) → PR F (pubnet, runbook, backlog, evidence); evidence from local runs is labelled local; the backlog batch is the first thing dropped if time runs out.
6. `card_status` returns `recentReceipts` (last 5, without signatures).
7. Guard refusals are stored and labelled as local limits; `unknown` never alerts.
Also: `alert_log` unique on `(dedupe_key, channel)`; only payments newer than the settings row count; owner withdrawals excluded from `threshold`; webhook URLs pass the SSRF guard; delivery after the response; `list_services` marks non-payable MCP entries; pubnet web fallback is all-or-nothing; the indexer is off on a pubnet build without a factory.
