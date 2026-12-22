# @mooring-live/x402-client

[![npm](https://img.shields.io/npm/v/%40mooring-live%2Fx402-client)](https://www.npmjs.com/package/@mooring-live/x402-client)

Pay [x402](https://x402.org)-protected APIs from a **Mooring spending card** on Stellar.

A card is a Soroban custom account (`__check_auth`) that holds USDC and enforces a spending
policy — periodic budget, per-payment cap, merchant allowlist, expiry, freeze/cancel — inside the
authorization path. This package is the agent-side client: it detects a `402`, checks the card's
policy locally, signs the payment with the agent key so the **card** is the payer, and turns every
refusal into a typed error instead of a bare `402` — `CardPolicyDenied` when the card's policy
said no, `PaymentError` for everything else.

The server side stays stock x402 (`@x402/express` + `@x402/stellar` + any facilitator built on
them — OpenZeppelin Channels and Rail402 are both verified); only the client scheme is Mooring's,
because the stock one cannot sign for a contract account.

Apache-2.0. **Stellar testnet only** — not audited, not on mainnet.

## Install

```sh
npm i @mooring-live/x402-client @stellar/stellar-sdk
```

`@stellar/stellar-sdk` is a dependency of the client, but you import `Keypair` from it yourself,
so install it alongside. The CLI (`npm i -g @mooring-live/cli`) wraps the same client for shell use.

Requires Node.js 20+.

## Usage

```ts
import { Keypair } from "@stellar/stellar-sdk";
import { CardPolicyDenied, PaymentError, createMooringFetch, getSettlement } from "@mooring-live/x402-client";

const fetchWithPayment = createMooringFetch({
  card: "CAJPWJBF…AHCJ",                                 // card contract address (the payer)
  agent: Keypair.fromSecret(process.env.AGENT_SECRET!),  // the card's registered signer
  network: "stellar:testnet",
});

const res = await fetchWithPayment("https://api.example.com/weather");
console.log(await res.json());
console.log("settled:", getSettlement(res)?.transaction);
```

That is the whole integration: `fetchWithPayment` is a drop-in `fetch`. A `402` is answered by
paying from the card and retrying; a `200` carries a `PAYMENT-RESPONSE` header that
`getSettlement` decodes into `{ success, transaction, network, payer }`, where `payer` is the
card.

## Handling a refusal

```ts
try {
  await fetchWithPayment(url);
} catch (err) {
  if (err instanceof CardPolicyDenied) {
    // err.reason: "over_budget" | "not_allowlisted" | "expired" | …
    // err.stage:  "precheck" | "simulate" | "verify" | "settle"
    // err.contractError: the card's error code, when the contract spoke (1–8)
    console.error(`payment refused: ${err.reason} at ${err.stage}`);
  } else if (err instanceof PaymentError) {
    // Not the card's verdict. err.kind: "rejected" | "unconfirmed"
    console.error(`payment ${err.kind}: ${err.detail}`, err.transaction);
  } else {
    throw err; // a network/server problem the client did not classify
  }
}
```

**Failed payments are never retried automatically**, at any stage.

`CardPolicyDenied` means exactly one thing: **the card's policy refused**. Everything else is a
`PaymentError`, so a caller can treat the first as a policy decision without further checks.

| `PaymentError.kind` | When | Was the card debited? |
|---|---|---|
| `rejected` | the facilitator refused before submitting — a malformed payload, a fee above its ceiling, an expiration too far out, a 5xx — or the client's own CAP-71 credential guard fired before signing | no |
| `unconfirmed` | the settlement state is unknown or contradictory: the server reported a failure for a transaction the ledger accepted, the transaction was never observed within the reconciliation window, the server answered a bare `402` with no `PAYMENT-REQUIRED` and no `PAYMENT-RESPONSE` (an MPP seller: any non-OK answer without a `Payment-Receipt`; the detail carries what the seller said), or the paid request failed in transit after the payment was sent (`paid request failed in transit: …`) | possibly — reconcile `err.transaction` and the card's `spent` before retrying |

The facilitator answers `settle_exact_stellar_transaction_failed` both for a transaction the
ledger rejected and for one it stopped waiting for, so a settle failure carrying a hash is
reconciled against the RPC (~10 s) before it is named: a transaction the ledger accepted is never
reported as a policy denial.

### Stages

| Stage | When | Reached the network? |
|---|---|---|
| `precheck` | the local policy mirror refused, before anything was signed | two read-only simulations of the card's views |
| `simulate` | the card's own `__check_auth` refused, in the enforcing simulation the client runs after signing; the reason is read from the simulation's diagnostic events | no — nothing left the process, no fee paid |
| `verify` | the facilitator refused the payload | yes; nothing submitted on-chain |
| `settle` | the settlement transaction failed on-chain — confirmed with the RPC, and attributed to the card only when the failure's diagnostics name it | yes; a transaction was submitted and failed |

### Reasons

`frozen`, `cancelled`, `expired`, `not_allowlisted`, `over_per_tx_cap`, `over_budget`,
`wrong_token`, `insufficient_balance`, `bad_signature`, `wrong_context`, `unknown`.

Card contract codes map as #1 `bad_signature`, #2 `wrong_context`, #3 `frozen`, #4 `cancelled`,
#5 `expired`, #6 `not_allowlisted`, #7 `over_per_tx_cap`, #8 `over_budget`. `wrong_token` and
`insufficient_balance` are pre-check-only verdicts. `unknown` is **not a policy verdict** — only
an unclassified one: the card refused but the client could not read which rule. It covers a card
that could not be read (the pre-check fails **closed**), a facilitator `simulation_failed` the
re-run pre-check no longer explains, and an on-chain failure whose diagnostics do not name the
card.

## Allowing a merchant from a denial

A `not_allowlisted` denial carries `err.merchant` (`payTo`, and when known `amount`, `network` and
`url`, the service URL with its query string removed). When `url` is known the message ends with a
link the card's owner can open to allow the merchant:

```
https://app.mooring.live/allow?card=<C…>&url=<service url without query>
```

`allowMerchantUrl(appUrl, card, serviceUrl)` builds the same link. Point it at another deployment
of the app with the `appUrl` option (default `https://app.mooring.live`).

## Paying MPP charge sellers

`pay()` is one entry point for both protocols. It requests the URL and, on a `402`, pays with
whichever one the seller speaks: x402 (`PAYMENT-REQUIRED`) or an MPP (Machine Payments Protocol)
Stellar **charge** (`WWW-Authenticate: Payment`). The seller's `402` is reused, so a paid request
costs two round trips.

```ts
import { pay } from "@mooring-live/x402-client";

const { response, protocol, settlement, receipt } = await pay(url, undefined, {
  card: "CAJPWJBF…AHCJ",
  agent: Keypair.fromSecret(process.env.AGENT_SECRET!),
  network: "stellar:testnet",
});
console.log(protocol, settlement?.txHash, await response.text());
```

`PayResult` carries `response`, `protocol` (`"x402" | "mpp" | "none"`; `none` when the seller did
not ask for payment), `settlement` (`{ txHash, amount, payTo, asset, network }` or `null`) and
`receipt` (the agent-signed receipt, or `null` when nothing was paid). Refusals are the same typed
errors as above, plus `GuardDenied` (next section).

MPP is supported in **pull mode only**: the client signs, the seller broadcasts the transaction.
The agent account pays the network fee unless the seller sponsors it, so for agent-paid
(unsponsored) charges the agent account must exist and hold XLM for the fee (testnet: fund it with
friendbot); an unfunded agent account is a `PaymentError` `rejected` with an `agent_unfunded: …`
detail, before anything is handed to the seller. The credential's `source`
is `did:pkh:stellar:testnet:<card>`, so the card is the payer. Stock `@stellar/mpp` servers
currently accept only `G…` payers; the hosted Mooring seller accepts cards, and an upstream fix is
being prepared.

## Guard rails and receipts

An agent-side guard decides **before the agent key signs anything**. It is separate from the
card's on-chain policy: the card stays the authority, the guard is a second, local limit.

```ts
import { pay, GuardDenied, parseGuardConfig } from "@mooring-live/x402-client";
import { defaultStateDir, fileGuard } from "@mooring-live/x402-client/node";

const caps = parseGuardConfig({ dailyCap: "5", maxPerTx: "0.50" }); // decimal USDC -> base units
const guard = fileGuard({ stateDir: defaultStateDir(), caps }); // or new MemoryGuard(caps) in memory
try {
  await pay(url, undefined, { card, agent, network: "stellar:testnet", guard });
} catch (err) {
  if (err instanceof GuardDenied) console.error(err.reason, err.attempted, err.limit);
}
```

- **Caps** are decimal USDC strings: `dailyCap` (per card, per UTC day), `totalCap` (per card, all
  time) and `maxPerTx`.
- **Config loading (Node):** `loadGuardConfig(cwd)` from the `@mooring-live/x402-client/node`
  subpath reads `mooring.guard.json` in `cwd` over the environment (`MOORING_DAILY_CAP`,
  `MOORING_TOTAL_CAP`, `MOORING_MAX_PER_TX`), key by key; spread your own options over its result
  before `parseGuardConfig` (the CLI does this with its flags). In the browser, build the config
  yourself (`guardCapsFromEnv` reads any string record).
- **Stop switch:** `guard.stop(reason?, card?)` and `guard.resume(card?)`. With `fileGuard` the
  switch is the `stop` file in the state directory, so another process can flip it.
- **Decision order:** stopped, then `max_per_tx`, then daily, then total. Open reservations count
  against the caps, so concurrent payments cannot jointly overshoot.
- **A refusal is `GuardDenied`**, thrown before anything is signed. It reaches neither `onDenial`
  (the card's refusals) nor `onPaymentError`.
- **Receipts** are signed by the agent key (`signReceipt` / `verifyReceipt`) for every attempt with
  known terms: settled, denied or failed. Pass `onReceipt` to `pay()` to collect them.
  `appendReceipt(stateDir, r)` (Node) appends one to the ledger `<stateDir>/receipts.jsonl`; the
  directory is always passed explicitly — `defaultStateDir()` gives the default, `~/.mooring`, or
  `$MOORING_HOME` when set (e.g. `onReceipt: (r) => appendReceipt(defaultStateDir(), r)`).
- A payment whose outcome is `unconfirmed` **counts as spent** in the guard until you reconcile it.
- `fileGuard` serialises processes with `spend.lock` in the state directory, and replaces a lock older
  than 30 s one taker at a time (`spend.lock.takeover`); a process stalled for more than 30 s while
  holding the lock can still remove its successor's.

The main entry is browser-safe. The `@mooring-live/x402-client/node` subpath (`fileGuard`, the
ledger, config loading) uses the filesystem and is **Node-only**.

### Denial reports

`pay()` sends nothing to Mooring unless you pass `report`. With it, the signed receipt of each
denied payment is POSTed to `<app>/api/cards/<card>/denials` with a 3 s timeout. The request is not
awaited and never changes the outcome of `pay()`.

```ts
await pay(url, undefined, { card, agent, network: "stellar:testnet", report: {} });
// report: { url?, fetch?, onError? } — url defaults to appUrl, else https://app.mooring.live
```

#### What a denial report contains

When a payment is denied (by the card's policy or by a local guard cap or stop switch), its signed
receipt is sent to the Mooring app so the card owner can be alerted. The report is that receipt:

- the card and the agent's address (public key), with the agent key's signature over the receipt
- the merchant (`payTo`), the asset, the amount in USDC base units, the network and the protocol
- the seller URL without its query string or fragment, when the request had an http(s) URL
- the reason and the timestamp, with the receipt's id, version and `denied` status

It never contains the request body or headers, or any secret key. Settled and failed payments are
not reported. Leave `report` out, or pass `false`, to send nothing. The CLI, the agent kit and the MCP server
turn it on unless `MOORING_REPORT_DENIALS=0`.

## Options

| Option | Type | Default | Meaning |
|---|---|---|---|
| `card` | `string` | — | card contract address (`C…`); it is the payer |
| `agent` | `Keypair` | — | the card's registered signer |
| `network` | `"stellar:testnet" \| "stellar:pubnet"` | — | CAIP-2 network; pubnet is [locked](#pubnet-is-behind-a-flag) |
| `rpcUrl` | `string` | `MOORING_RPC_URL`, else the public testnet RPC; **required** on pubnet | Soroban RPC endpoint |
| `allowPubnet` | `boolean` | `false` | unlocks `stellar:pubnet`, as `MOORING_ALLOW_PUBNET=1` does |
| `precheck` | `boolean` | `true` | run the local policy mirror before signing |
| `appUrl` | `string` | `https://app.mooring.live` | base URL of the Mooring app used in the allow link |
| `onDenial` | `(d: CardPolicyDenied) => void` | — | called at every denial stage |
| `onPaymentError` | `(e: PaymentError) => void` | — | called for every non-policy failure |
| `fetch` | `typeof fetch` | `globalThis.fetch` | transport (`createMooringFetch` and `pay`) |

### Pubnet is behind a flag

`stellar:pubnet` is off until the audit. It needs both:

- `allowPubnet: true`, or the environment variable `MOORING_ALLOW_PUBNET=1`
- an RPC URL: `rpcUrl`, or the environment variable `MOORING_RPC_URL`
  ([providers](https://developers.stellar.org/docs/data/apis/rpc/providers))

Without the flag, `pay()` rejects before any request with `PubnetLocked`:

> pubnet_locked: stellar:pubnet is behind a flag until the audit: set MOORING_ALLOW_PUBNET=1. There
> is no Mooring factory on pubnet; cards cannot be created there yet.

With the flag and no RPC URL the code is `rpc_required`; any other network name is
`invalid_network`. `resolveNetwork(input, env?)` applies the same rules and returns the passphrase,
RPC URL, USDC contract, facilitator URL and explorer base of a network. `env` defaults to
`process.env`; a browser has none, so pass the options there. `MOORING_RPC_URL` also replaces the
default RPC on testnet, so unset it when you switch networks.

## API

| Export | What it does |
|---|---|
| `createMooringFetch(opts)` | a `fetch` that pays from the card and rejects with `CardPolicyDenied` or `PaymentError`, never a bare `402`; builds a fresh client per call, so it is safe to share |
| `createMooringClient(opts)` | the underlying `x402Client`. **Single-flight per instance** — x402's hooks carry no request identity, so build one per payment. Used directly it is stock x402: it throws generic errors and returns bare `402`s, and only `onDenial` / `onPaymentError` carry the typed reason |
| `getSettlement(res)` | decodes `PAYMENT-RESPONSE`; `null` when absent or undecodable (a settlement you cannot read is not a failed payment) |
| `CardPolicyDenied`, `DenialReason`, `DenialStage`, `CARD_ERROR_CODES`, `classifyContractError`, `cardDenialFromEvents` | typed denials (payment-path codes 1-8) |
| `CARD_ERRORS` | the full contract error table (codes 1-13, including owner-operation errors like `InvalidLabel`) mapped to short user-facing sentences |
| `PaymentError` | every failure that is *not* the card's policy (`rejected` / `unconfirmed`) |
| `reconcileSettlement(rpcUrl, network, hash)` | asks the ledger what became of a settlement transaction |
| `resolveNetwork(input, env?)`, `NetworkConfig`, `PubnetLocked`, `USDC_BY_NETWORK`, `FACILITATOR_BY_NETWORK`, `EXPLORER_BY_NETWORK` | per-network settings and the pubnet gate |
| `precheck(info, merchants, terms, now)` | the local policy mirror, on its own |
| `readCardInfo(rpcUrl, passphrase, card)`, `readMerchants(…)` | read-only card views (`info()`, `merchants()`); `CardInfo.label` is the owner-chosen display name |
| `pay(url, init, opts)`, `PayOptions`, `PayResult` | one call for x402 and MPP charge sellers; adds `guard`, `usdc`, `onReceipt` to the client options |
| `detectProtocol`, `selectChargeChallenge`, `chargeMethod` | read a `402` and pick the protocol / MPP charge challenge it offers |
| `GuardDenied`, `GUARD_REASONS`, `isGuardReason`, `MemoryGuard`, `parseGuardConfig`, `guardCapsFromEnv`, `formatUsdc` | the local guard: refusal error, its reasons, in-memory implementation, config parsing, env caps, base units to decimal USDC |
| `signReceipt`, `verifyReceipt`, `canonicalReceipt`, `receiptId` | agent-signed payment receipts |
| `@mooring-live/x402-client/node`: `fileGuard`, `defaultStateDir`, `loadGuardConfig`, `appendReceipt`, `readReceipts`, `exportReceipts` | Node-only: file-backed guard and stop file, state directory, `mooring.guard.json` loading, the JSONL receipt ledger |
| `CardExactStellarScheme` | the x402 `exact` scheme client whose payer is the card |
| `signCardAuthEntries(tx, card, agent, expirationLedger)` | signs a card auth entry with the agent key |

## Notes

- The pre-check is **advisory**. The card contract is the authority and runs again at settlement;
  the pre-check only avoids spending a signature and a round-trip on an obvious refusal.
- Muxed (`M…`) destinations are not payable — a Soroban `Address` does not exist for them.
- The client records legacy (v1) auth credentials (`useUpgradedAuth: false`) because the deployed
  OZ Channels stack rejects CAP-71 `ADDRESS_V2` as malformed. It also **asserts** what the RPC
  actually recorded and refuses to sign a v2 card entry, and `@stellar/stellar-sdk` is pinned
  exactly to `17.4.0` while the workaround stands. All three go away together; see
  `docs/x402-integration.md`.
- The auth entry expires at `latestLedger + max(2, ceil(maxTimeoutSeconds / 6) - 2)` — a
  deliberately conservative ledger estimate, so the expiry stays inside the window the facilitator
  computes from its own.

Full guide: [`docs/x402-integration.md`](../../docs/x402-integration.md). Testnet evidence:
[`docs/testnet.md`](../../docs/testnet.md).
