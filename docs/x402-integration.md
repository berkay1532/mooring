# x402 integration (D2)

How a Mooring card pays an [x402](https://x402.org)-protected API, what the client does at each
step, and what it does when the card's policy says no.

The pieces:

| Piece | Where | What it is |
|---|---|---|
| `@mooring-live/x402-client` | `packages/x402-client` | x402 client whose payer is a card (`C…`), plus the local policy mirror and typed denials |
| `@mooring-live/cli` | `packages/cli` | `mooring keygen` / `create` / `status` / `pay` |
| Example merchant server | `examples/merchant-server` | stock `@x402/express` + `@x402/stellar` resource server |
| Facilitator | OpenZeppelin Channels | unmodified; verifies and settles, sponsors the Stellar fee |

Everything on the server side is stock x402. Only the **client scheme** is Mooring's, and only
because the stock one cannot sign for a contract account — see
["Why Mooring ships its own client scheme"](#why-mooring-ships-its-own-client-scheme).

## How a payment flows

```
agent                     merchant server            facilitator            Stellar
  │  GET /weather              │                          │                    │
  │ ─────────────────────────► │                          │                    │
  │  402 + PAYMENT-REQUIRED    │                          │                    │
  │ ◄───────────────────────── │                          │                    │
  │                                                                            │
  │ (1) pre-check: read info() + merchants() from the card ────────────────────►│
  │     over budget / not allowlisted / expired → CardPolicyDenied @ precheck   │
  │                                                                            │
  │ (2) build USDC.transfer(card, payTo, amount), simulate ────────────────────►│
  │ (3) sign the card's auth entry with the agent key (custom authorizeEntry)   │
  │ (4) re-simulate — signed entries make it enforcing: __check_auth runs ─────►│
  │     card refuses → CardPolicyDenied @ simulate (nothing sent, no fee)       │
  │                                                                            │
  │  GET /weather + PAYMENT     │                         │                    │
  │ ──────────────────────────► │   POST /verify          │                    │
  │                             │ ──────────────────────► │  simulate ────────►│
  │                             │   POST /settle          │                    │
  │                             │ ──────────────────────► │  submit (fees ────►│
  │                             │                         │  sponsored)        │
  │  200 + PAYMENT-RESPONSE     │                         │                    │
  │ ◄────────────────────────── │                         │                    │
```

Step by step:

1. **402.** The resource server answers with the payment terms: `scheme: "exact"`, `network`,
   `payTo`, `asset` (the USDC SAC), `amount` in base units, `maxTimeoutSeconds`, and
   `extra.areFeesSponsored: true`.
2. **Pre-check** (`onBeforePaymentCreation`). The client simulates the card's `info()` and
   `merchants()` views — read-only, nothing signed or submitted — and evaluates the same rules
   the contract will: token, state, expiry, allowlist, per-tx cap, remaining budget, balance. A
   refusal aborts the payment before the agent key touches anything. Reading the card is
   **fail-closed**: if the RPC call fails, the payment is aborted, not attempted.
3. **Build.** `CardExactStellarScheme` assembles one `invokeHostFunction` calling
   `asset.transfer(card, payTo, amount)` — the card contract address is the `from` argument, so
   the card is the payer — and simulates it.
4. **Sign.** `signCardAuthEntries` signs the card's auth entry with the agent ed25519 key through
   a custom `authorizeEntry`, with
   `expiration = latestLedger + max(2, ceil(maxTimeoutSeconds / 6) - 2)`. The facilitator derives
   its own ceiling from a Horizon-sampled ledger time and refuses anything more than two ledgers
   past it, so the client assumes a *slower* ledger (6 s) than the stock client's 5 s constant and
   keeps a two-ledger margin: the expiry only has to outlive settlement, and shorter is never
   rejected.
5. **Enforcing simulation.** The transaction is re-simulated with the signed entry in place. Now
   the host actually runs the card's `__check_auth`, so a payment the policy refuses fails
   *here* — locally, before any facilitator sees it and before any fee is paid.
6. **Retry with payment.** `@x402/fetch` re-sends the request with the base64 transaction
   envelope in the `PAYMENT` header.
7. **Verify / settle.** The server hands the payload to the facilitator, which re-simulates it
   (`/verify`), then rebuilds it with its own account as the transaction source, signs, submits
   and polls (`/settle`). The card pays USDC; the facilitator pays the Stellar fee.
8. **200 + `PAYMENT-RESPONSE`.** `getSettlement(res)` decodes the header into
   `{ success, transaction, network, payer }` — `payer` is the card's `C…` address.

## Why Mooring ships its own client scheme

The stock `@x402/stellar` client cannot sign for a card. `AssembledTransaction.signAuthEntries`
(stellar-sdk 17) coerces the SEP-43 `signAuthEntry` result to raw signature bytes and takes the
public key **from the auth entry's credential address** — here the card's `C…` address, on which
`Keypair.fromPublicKey` throws. The `{ signature, publicKey }` return shape a custom account
needs is only reachable by passing a custom `authorizeEntry` to `signAuthEntries`, which
`ExactStellarScheme` does not expose.

So Mooring ships `CardExactStellarScheme implements SchemeNetworkClient`. It produces **exactly
the same payload** as the stock scheme — one `invokeHostFunction` calling
`asset.transfer(from, to, amount)`, re-simulated after signing, returned as a base64 envelope.
Only the signing differs. The facilitator, the server middleware and `@x402/fetch` are used
unmodified.

The other half of the same decision: the payment path is a **plain SAC `transfer`**, not a
guarded `card.pay()` entrypoint. The facilitator rejects any payload whose invoked contract is
not the payment asset or whose function is not `transfer`, so the policy has to live in the
authorization path. Full reasoning in `docs/spike-w1-auth-mechanism.md`.

## Denial semantics

A refusal by the **card's policy** surfaces as `CardPolicyDenied`, carrying a `reason`, the
`stage` it was caught at, and — where the contract spoke — `contractError`. That error means one
thing and only that thing: *the card said no*. Every other way a payment can fail to deliver the
resource is a `PaymentError` (see [below](#paymenterror-everything-that-is-not-the-cards-verdict)),
so a caller can treat `CardPolicyDenied` as a policy decision without checking anything else.

| Stage | How it is detected | What the client throws | Reached the network? | Retryable |
|---|---|---|---|---|
| `precheck` | local mirror of the policy over `info()` + `merchants()`, before signing | `CardPolicyDenied(reason, "precheck")` | two read-only simulations, nothing signed | Not automatically. The card must change (owner action, funding, or the budget period rolling over) before the same payment can succeed. |
| `simulate` | the client's own **enforcing** simulation runs the card's `__check_auth`; the host diagnostic `["failed account authentication with error", <card>, Error(Contract, #N)]`, read from the simulation's diagnostic events (or from the error text, where an RPC repeats them), names the code | `CardPolicyDenied(reason, "simulate", { contractError })` | no — the payload never leaves the process, no fee is paid | Not automatically. This is the card's own verdict. |
| `verify` | the facilitator answered the paid request with another 402; the client re-evaluates the card and parses any contract error out of the response | `CardPolicyDenied(reason, "verify", { contractError?, detail })` | yes — the payload reached the facilitator; nothing was submitted on-chain | Not automatically. |
| `settle` | the settlement response came back `success: false`; the facilitator did not observe success within its window, so the client reconciles the hash against the RPC before deciding, and reports a denial only for a transaction the ledger actually rejected whose diagnostics name the card | `CardPolicyDenied(reason, "settle", { contractError?, detail: "… tx=<hash>" })` | yes — a transaction was submitted and failed | Not automatically. This is the concurrency case (see Known limits); whether a caller re-tries is the caller's decision, made once it knows the reason. |

**Denied payments are never retried automatically.** `createMooringFetch` rejects; it does not
re-attempt the request, and it never returns a bare 402 for a payment that was denied.

Reasons (`DenialReason`):

| Reason | Card error | Meaning |
|---|---|---|
| `bad_signature` | #1 | the signature is not the card's registered agent key |
| `wrong_context` | #2 | the auth context is not exactly one `token.transfer(card, …)` |
| `frozen` | #3 | the owner froze the card |
| `cancelled` | #4 | the card is cancelled |
| `expired` | #5 | past the policy expiry |
| `not_allowlisted` | #6 | `payTo` is not on the card's merchant allowlist |
| `over_per_tx_cap` | #7 | amount above `max_per_tx` |
| `over_budget` | #8 | amount above what is left in the current period |
| `wrong_token` | — | the 402 asks for an asset that is not the card's token (pre-check only) |
| `insufficient_balance` | — | the card's USDC balance is below the amount (pre-check only) |
| `unknown` | — | the card refused, but the client could not read *which* rule — it is not a policy verdict, only an unclassified one. It covers a card that could not be read at pre-check, a facilitator `simulation_failed` the re-run pre-check no longer explains (typically a race), and an on-chain failure whose diagnostics do not name the card. |

One refusal by the facilitator has its own code in [`explainDenial`](#explaining-a-refusal). It is a
`PaymentError` (`rejected`), not a `CardPolicyDenied`:

| Code | Card error | Meaning |
|---|---|---|
| `fee_ceiling` | — | the transaction needs more resource fee than the facilitator sponsors (`…_fee_exceeds_maximum`), usually storage rent; retry `later`, after an agent-paid MPP payment or an owner `stellar contract restore`/`extend` of both the card instance and the shared card code (see [Known limits](#known-limits)) |

### Allowing a merchant from a denial

A `not_allowlisted` denial carries `err.merchant` (`{ payTo, url?, amount?, network? }`), the
merchant the payment was addressed to, and its message ends with `— allow it: <link>`. The link
opens the web app's `/allow` screen for this card and service (`appUrl` in the client options
overrides the default `https://app.mooring.live`); the query string of the service URL is
stripped from it. The owner approves there in one transaction and the agent's next request
succeeds. The CLI prints the same link on an `Allow it: <link>` line.

### Explaining a refusal

`explainDenial(input)` turns any refusal into one structure:
`{ code, stage?, title, cause, fix, fixUrl?, retry }`. `input` is a thrown error
(`CardPolicyDenied`, `GuardDenied`, `PaymentError`) or a `{ code, card?, merchant?, appUrl?, detail? }`
object. An `Error` that carries only the text of one of those messages (the error message as `String(err)` prints it, or as a script logged it; the CLI's own `Refused:` block is a rendering, not an error message) is
recognised too. `retry` is `never`, `after_owner_action`, `later` or `now`; `fixUrl` is the allow link for
`not_allowlisted` when the card and the service URL are known. A failure it does not recognise comes
back as `unknown`. The CLI's `Refused:` output and the [MCP server](mcp.md) both use it.

```ts
try {
  await fetchWithPayment(url);
} catch (err) {
  if (!(err instanceof Error)) throw err;
  const { title, fix, retry, fixUrl } = explainDenial(err);
  console.error(title, fix, retry, fixUrl ?? "");
}
```

### `PaymentError` — everything that is not the card's verdict

```ts
class PaymentError extends Error {
  kind: "rejected" | "unconfirmed";
  transaction?: string;  // the settlement hash, when one exists
  detail?: string;       // the facilitator's reason, verbatim where it gave one
}
```

| `kind` | What happened | Was the card debited? | What to do |
|---|---|---|---|
| `rejected` | the facilitator (or the transport) refused the payment **before submitting** it: `invalid_exact_stellar_payload_malformed`, `…_fee_exceeds_maximum`, `…_signature_expiration_too_far`, a 5xx, a transport failure — or the client's own CAP-71 guard, before the agent key signed anything | no — nothing reached the ledger | fix the payload or the configuration; retrying the same payment unchanged will fail the same way |
| `unconfirmed` | the settlement state is unknown or contradictory: the server reported a failure for a transaction the ledger **accepted**, or the transaction was never observed within the reconciliation window, or the server answered a bare `402` with neither a `PAYMENT-REQUIRED` nor a `PAYMENT-RESPONSE` header | **possibly** — the resource was not delivered either way | reconcile `transaction` against the network (Horizon/RPC `getTransaction`) and check the card's `spent` before retrying; when there is no hash, the card's `info()` is the record that settles it |

Why `unconfirmed` exists: the facilitator answers `settle_exact_stellar_transaction_failed` both
for a transaction the ledger rejected **and** for one whose 60-second poll simply ran out, and
`@x402/express` answers a bare `402 {}` from its own settlement path, *after* the facilitator may
already have submitted. Neither is evidence that the payment did not happen, so neither is ever
reported as a policy denial. When a settle failure carries a hash the client asks the RPC directly
(~10 s, one read per second) and only then decides: a transaction the ledger accepted is
`unconfirmed`, never a denial of the card's.

Both errors are thrown by `createMooringFetch` and never swallowed; `onDenial` fires for
`CardPolicyDenied` and `onPaymentError` for `PaymentError`.

```ts
try {
  const res = await fetchWithPayment(url);
} catch (err) {
  if (err instanceof CardPolicyDenied) console.error(err.reason, "at", err.stage);
  else if (err instanceof PaymentError && err.kind === "unconfirmed") {
    console.error("reconcile", err.transaction ?? "(no hash)", err.detail);
  } else if (err instanceof PaymentError) console.error("refused:", err.detail);
  else throw err;
}
```

## Server setup

The example server (`examples/merchant-server`) is a stock `@x402/express` resource server; there
is nothing Mooring-specific in it. That is the point: a card pays ordinary x402 APIs.

```sh
cp examples/merchant-server/.env.example examples/merchant-server/.env
# fill in OZ_API_KEY and STELLAR_RECIPIENT, then:
npm start -w @mooring/example-merchant-server
```

| Env var | Meaning |
|---|---|
| `STELLAR_NETWORK` | `stellar:testnet` (default) or `stellar:pubnet` |
| `STELLAR_RECIPIENT` | the merchant `G…` account that receives USDC — **it needs a USDC trustline**, or settlement fails |
| `FACILITATOR_URL` | default `https://channels.openzeppelin.com/x402/testnet` |
| `OZ_API_KEY` | OpenZeppelin Channels key — generate one at <https://channels.openzeppelin.com/testnet/gen> |
| `PORT` | default `3001` |

Routes are declared as prices; `defaultRoutes` ships `GET /weather` at `$0.001` and
`GET /premium` at `$20` (deliberately above a typical card's per-tx cap, so the pre-check has
something to refuse).

For the merchant to be payable **by a given card**, its `payTo` address must also be on that
card's allowlist (`add_merchant`, one of the card's owner operations — alongside `remove_merchant`,
`freeze`, `unfreeze`, `cancel`, `withdraw`, `set_policy`, `set_signer`, and `set_label` for the
on-chain card label).

## Client setup

```ts
import { Keypair } from "@stellar/stellar-sdk";
import { CardPolicyDenied, createMooringFetch, getSettlement } from "@mooring-live/x402-client";

const fetchWithPayment = createMooringFetch({
  card: "CAJPWJBF…AHCJ",                              // the card contract address
  agent: Keypair.fromSecret(process.env.AGENT_SECRET!), // the card's registered signer
  network: "stellar:testnet",
});

try {
  const res = await fetchWithPayment("http://localhost:3001/weather");
  console.log(await res.json(), getSettlement(res)?.transaction);
} catch (err) {
  if (err instanceof CardPolicyDenied) console.error(err.reason, "at", err.stage);
  else throw err;
}
```

`createMooringClient(opts)` returns the underlying `x402Client` if you want to wire it into
something other than `fetch`. Two caveats. One instance is **single-flight** (see Known limits);
`createMooringFetch` builds a fresh one per call, so it is safe to share. And the returned
`x402Client` is stock x402: it throws x402's own generic errors and hands back bare `402`
responses. Used directly, the **hooks are the only place the typed reason appears** — pass
`onDenial` and `onPaymentError` and read them there. Turning those into thrown `CardPolicyDenied`
/ `PaymentError` is what `createMooringFetch` adds.

Options:

| Option | Default | Meaning |
|---|---|---|
| `card` | — | card contract address (`C…`), the payer |
| `agent` | — | `Keypair` of the card's registered signer |
| `network` | — | `"stellar:testnet"` or `"stellar:pubnet"` |
| `rpcUrl` | testnet default; **required** on pubnet | RPC endpoint |
| `allowPubnet` | `false` | unlocks `stellar:pubnet` (see [Network gate and preflight](#network-gate-and-preflight)) |
| `precheck` | `true` | run the local policy mirror before signing |
| `onDenial` | — | called with the `CardPolicyDenied` at every stage |
| `onPaymentError` | — | called with the `PaymentError` for every non-policy failure |
| `fetch` | `globalThis.fetch` | transport (`createMooringFetch` only) |

x402's own USD-based spend controls are switched off (`spendControls: false`): the card enforces
the limits on-chain, and a second, unrelated cap in the client would only get in the way.

`readCardInfo` (also exported from `@mooring-live/x402-client`) returns the same `CardInfo` the
pre-check reads: `owner`, `signer`, `token`, `label` (the card's on-chain, owner-settable label),
`policy`, `state`, `period`, `remaining`, `balance`, `allow_count` — a plain read-only simulation,
no signing or fees. The label is opaque bytes (1..=32); consumers must treat it as untrusted text
(escape when rendering).

### From the CLI

Install it with `npm i -g @mooring-live/cli`, or run it from the workspace
(`npm ci && npm run build`, then `alias mooring="node $PWD/packages/cli/dist/index.js"`).

```sh

mooring keygen --hex                       # new agent keypair (--hex prints the BytesN<32> signer)
OWNER_SECRET=S… mooring create --label ops-agent --signer G… --budget 5 --period 1d   # owner-signed create_card at the next discoverable salt
mooring status --card C… --json            # label, on-chain policy, period, remaining budget, allowlist
AGENT_SECRET=S… mooring pay http://localhost:3001/weather --card C…
```

```
Refused: The merchant is not on the card's allowlist [not_allowlisted at precheck]
This merchant is not on the card's allowlist.
Next: Ask the card owner to allow this merchant.
Allow it: https://app.mooring.live/allow?card=C…&url=http%3A%2F%2Flocalhost%3A3001%2Fweather
```

`mooring pay` prints the HTTP status, the settlement transaction hash and the body. A policy
denial prints the `Refused:` block above (title, cause, `Next:` and, for an unlisted merchant,
`Allow it:`) and exits with code **2**, so a shell script can tell a refused payment from a broken
one. A local guard refusal also exits **2**, with `refused before signing: …` as its first line;
`agent_unfunded` exits **1**. `--no-precheck` skips the local mirror (the card still
enforces); `--agent-secret-env <NAME>` reads the secret from a different env var; `--network` and
`--rpc` select the network.

## Network gate and preflight

`stellar:pubnet` is locked until the audit. It needs **both** an unlock and an explicit RPC URL:

| Entry point | Unlock | RPC |
|---|---|---|
| Library | `allowPubnet: true`, or `MOORING_ALLOW_PUBNET=1` | `rpcUrl` (`resolveNetwork` also reads `MOORING_RPC_URL`) |
| CLI | `--allow-pubnet`, or `MOORING_ALLOW_PUBNET=1` | `--rpc`, or `MOORING_RPC_URL` |
| MCP server, agent kit | `MOORING_ALLOW_PUBNET=1` | `MOORING_RPC_URL` |
| Web app build | `NEXT_PUBLIC_ALLOW_PUBNET=1` | `NEXT_PUBLIC_RPC_URL` |

The two refusals, as the client and CLI print them:

```
pubnet_locked: stellar:pubnet is behind a flag until the audit: set MOORING_ALLOW_PUBNET=1. There is no Mooring factory on pubnet; cards cannot be created there yet.
rpc_required: stellar:pubnet needs an RPC URL (--rpc or MOORING_RPC_URL); pick a provider from developers.stellar.org/docs/data/apis/rpc/providers
```

Unlocking does not deploy anything: there is no Mooring factory on pubnet, and `KNOWN_DEPLOYMENTS`
is testnet-only. The steps a deployment would take are drafted in
[mainnet-runbook.md](mainnet-runbook.md).

`mooring preflight` reports on a network and, optionally, on one card's payment:

```sh
AGENT_SECRET=… mooring preflight --card C… --merchant G… --amount 0.001
mooring preflight --network stellar:pubnet --allow-pubnet --rpc https://your-pubnet-rpc.example
```

It checks RPC health, the latest ledger, protocol version and inclusion fee; the network's USDC
contract (`name`, `symbol`, `decimals`); the facilitator's `/supported`; and, with `--card`, the
local policy check and a simulation of the transfer. It **never submits a transaction**.

- **With an agent key** (enforcing), the authorization is signed and simulated, so the card's
  `__check_auth` runs: the report shows a refusal, or the resource fee and a fee estimate. Only this
  figure is comparable with the testnet measurements of 33 926 (1 merchant) and 49 380
  (32 merchants) stroops.
- **Without one**, the unsigned flow section is not a fee estimate, and a refusal by the card cannot
  be observed.

Options and exit codes are in the [CLI README](../packages/cli/README.md#preflight).

## Facilitator constraints the card honors

`@x402/stellar`'s facilitator scheme accepts a payload only under these rules, all of which
shaped the card contract:

| Constraint | How the card satisfies it |
|---|---|
| Exactly one `invokeHostFunction` operation | the payment is a single SAC `transfer`; no batching |
| Invoked contract = the asset, function = `transfer`, 3 args | no `card.pay()` entrypoint exists; the policy lives in `__check_auth` |
| `from` may be any address (G or C) | the card's `C…` address is the payer, unchanged |
| Simulation must succeed | a policy denial *is* a simulation failure — which is why the client runs its own enforcing simulation first and reports the reason |
| Auth entries: address-credentialed, no **sub-invocations** | `__check_auth` makes no cross-contract call; it verifies ed25519 and touches only its own storage |
| Exactly one `transfer` event, on the asset | `__check_auth` emits **no events**; events are reserved for owner operations |
| Fee ceiling: `minResourceFee + BASE_FEE ≤ maxTransactionFeeStroops` | measured, see below |

**Fee measurements** (from `docs/testnet.md` and `docs/spike-w1-auth-mechanism.md`):

| Measurement | Value |
|---|---|
| `minResourceFee`, 1-merchant allowlist (2026-09-09) | 33 926 stroops |
| `minResourceFee`, full 32-merchant allowlist (2026-09-12) | 49 380 stroops |
| `@x402/stellar` library **default** ceiling | 50 000 stroops |
| `max_fee` OZ Channels actually accepted and submitted | 51 175 stroops |
| `fee_charged` on that settlement | 38 773 stroops |

The 50 000 figure is the library's default, not a limit anyone imposed: OZ Channels settled a card
payment at `max_fee` 51 175, so its configured ceiling is higher (at least that; the exact value
is not published). Custom-account auth therefore fits, with the worst allowlist the card
supports. Re-measure if a change adds per-payment storage, or if a facilitator ever answers
`invalid_exact_stellar_payload_fee_exceeds_maximum`; the reduction levers are kept on file in the
"Open measurement" section of `docs/spike-w1-auth-mechanism.md`.

**Auth credential format (CAP-71).** `CardExactStellarScheme` simulates with
`useUpgradedAuth: false`, i.e. it records **legacy v1** `ADDRESS` credentials rather than the
CAP-71 `ADDRESS_V2` ones stellar-sdk 17 asks for by default. Measured 2026-09-12 against OZ
Channels testnet: a v2 payload is rejected as `invalid_exact_stellar_payload_malformed`, while
the identical payment recorded as v1 verifies and settles. `@x402/stellar` itself decodes v2, so
the failing decoder is elsewhere in the deployed facilitator stack (most plausibly a Rust
`stellar-xdr` of the same vintage as CLI 26.1.0, which also fails on a v2 envelope). Both formats
are valid on-chain and carry the same agent signature; only the signed preimage differs (v2 binds
the address). **This flag is transitional** — it becomes a no-op from protocol 28, so OZ has to
accept `ADDRESS_V2` first; remove it then. The full evidence is in `docs/testnet.md`.

Because the workaround depends on what the RPC and the SDK actually record, it is guarded on both
sides:

- **A runtime assertion.** After building the transfer, the scheme inspects every auth entry
  addressed to the card and throws `PaymentError("rejected", "RPC returned CAP-71 ADDRESS_V2
  credentials…")` if the credentials came back as `ADDRESS_V2` — before the agent key signs
  anything. Without it, a payload recorded in the wrong format is signed, sent, and refused as
  `invalid_exact_stellar_payload_malformed`, a reason that says nothing about why.
- **An exact SDK pin.** `@stellar/stellar-sdk` is pinned to **`17.4.0`** (no `^`) in
  `packages/x402-client`, `packages/cli` and `scripts/agent` for as long as the workaround stands,
  since a minor SDK release could change how auth credentials are recorded. Drop the pin together
  with the flag and the guard.

## Paying MPP charge sellers

`pay()` (from `@mooring-live/x402-client`) is one entry point for both protocols. It requests the
URL and, on a `402`, pays with whichever one the seller speaks. An MPP (Machine Payments Protocol)
Stellar **charge** looks like this on the wire:

1. The seller answers `402` with `WWW-Authenticate: Payment <challenge>`: the amount, the asset, the
   `payTo` address and the network.
2. The client retries with `Authorization: Payment <credential>`.
3. The seller verifies, settles and answers `200` with a `Payment-Receipt` header.

The client supports **pull mode only**: the credential type is `transaction`, a signed Soroban
`transfer` that the **seller broadcasts**. The card is the payer; the agent key signs the card's
authorization entry exactly as for x402. The credential's `source` is the DID
`did:pkh:stellar:testnet:<card>`, so the seller sees the card as the payer.

```ts
import { pay } from "@mooring-live/x402-client";

const { response, protocol, settlement, receipt } = await pay(url, undefined, {
  card: "CAJPWJBF…AHCJ",
  agent: Keypair.fromSecret(process.env.AGENT_SECRET!),
  network: "stellar:testnet",
});
console.log(protocol, settlement?.txHash, await response.text());
```

`protocol` is `"x402"`, `"mpp"` or `"none"` (the seller did not ask for payment); `settlement` is
`{ txHash, amount, payTo, asset, network }` or `null`; `receipt` is the agent-signed receipt (next
section), or `null` when nothing was paid.

**Who pays the network fee.** The card pays the merchant; the transaction's source pays the network
fee. Unless the seller sponsors the transaction, that source is the **agent account**, so it must
exist and hold a little XLM (testnet: fund it with friendbot,
`https://friendbot.stellar.org?addr=<G…>`). An unfunded agent account is a `PaymentError`
`rejected` with an `agent_unfunded: …` detail, raised before anything is handed to the seller (the
CLI prints the friendbot link and exits 1).

**Server-side limitation.** Stock `@stellar/mpp` charge servers currently accept only `G…` payers
and refuse a contract account even in pull mode. Mooring's hosted seller (`api.mooring.live`,
[`docs/seller.md`](seller.md)) does not depend on `@stellar/mpp` and carries no patch: it has its own
card-aware verifier on `mppx` that follows the same approach (a `C…` payer is accepted and its
authorization is validated by the enforcing simulation). The same change to `@stellar/mpp` is proposed upstream as
[stellar/stellar-mpp-sdk#115](https://github.com/stellar/stellar-mpp-sdk/pull/115); see
[`docs/upstream/stellar-mpp-sdk-contract-payers.md`](upstream/stellar-mpp-sdk-contract-payers.md).
Until it lands, an MPP seller built on the stock server will refuse a card.

**How refusals surface.** The same typed errors as x402:

- `CardPolicyDenied` at stage `verify`: the card's `__check_auth` said no.
- `PaymentError` `rejected` with `seller_refused: <line>`: the seller refused for another reason.
  `not_payable: …` is raised whenever the `402` offers nothing the card can pay: no x402 or MPP
  terms, unreadable x402 terms, or an MPP challenge no configured method can pay (for example
  another network).
- `PaymentError` `unconfirmed`: the credential was handed over and the outcome is not known (the
  seller answered without a `Payment-Receipt`, or the request failed in transit). It also covers a
  seller refusal after broadcast whose outcome is open (`transaction not confirmed: <hash>` /
  `transaction was not accepted: …`); then the error's `transaction` and the receipt's `txHash`
  carry the hash for reconciliation. The card may have been debited; reconcile before retrying.
- `sequence_conflict`: an agent-paid credential carries the agent account's next sequence number
  and it moved. Nothing was applied, so `pay()` retries **once** from a fresh credential. This holds
  only when the seller answers `402` with the bad-sequence text (`tx_bad_seq` / `txBAD_SEQ`), or the
  client's own simulation reports it; the same text under any other status is `unconfirmed`.
  Agent-paid MPP payments are serialized per agent key within one process, inside `pay()`; if you drive the lower-level
  charge method yourself, run them one at a time.

## Guard rails and receipts

The card's limits are enforced on-chain no matter what the agent does. `pay()` can also run an
agent-side **guard** that decides *before the agent key signs anything*: a second, local limit, not
a replacement for the card's policy.

**Caps** are decimal USDC strings: `dailyCap` (per card, per UTC day), `totalCap` (per card, all
time) and `maxPerTx`. In Node, `loadGuardConfig(cwd)` from `@mooring-live/x402-client/node` reads
them, key by key, in this order of precedence:

1. options you pass (the CLI's `--daily-cap`, `--total-cap`, `--max-per-tx`; in code, spread your
   own values over the loaded config before `parseGuardConfig`),
2. `mooring.guard.json` in the working directory
   (`{ "dailyCap": "5", "totalCap": "50", "maxPerTx": "0.5" }`),
3. `MOORING_DAILY_CAP`, `MOORING_TOTAL_CAP`, `MOORING_MAX_PER_TX`.

```ts
import { pay, GuardDenied, parseGuardConfig } from "@mooring-live/x402-client";
import { defaultStateDir, fileGuard, loadGuardConfig } from "@mooring-live/x402-client/node";

const caps = parseGuardConfig(loadGuardConfig(process.cwd()));
const guard = fileGuard({ stateDir: defaultStateDir(), caps });
try {
  await pay(url, undefined, { card, agent, network: "stellar:testnet", guard });
} catch (err) {
  if (err instanceof GuardDenied) console.error(err.reason, err.attempted, err.limit);
}
```

**Decision order:** stopped, then `max_per_tx`, then daily, then total. Open reservations count
against the daily and total caps, so concurrent payments cannot jointly overshoot.

**Stop switch.** `guard.stop(reason?, card?)` and `guard.resume(card?)`. With `fileGuard` the switch
is the `stop` file in the state directory, global or per card, so another process (`mooring stop`,
`mooring resume`) can flip it.

**A refusal is `GuardDenied`**, thrown before anything is signed. The CLI prints
`refused before signing: <reason> (<attempted> USDC attempted, limit <limit>)` and exits with code 2.
It reaches neither `onDenial` (the card's refusals) nor `onPaymentError`.

**Accounting.** A payment reserves its amount first. A settled payment is committed and always
counts. A rejected payment releases the reservation. An `unconfirmed` payment **counts as spent**
until you reconcile it, so an unknown outcome can only tighten the caps.

### Receipts

Every attempt with known terms (settled, denied or failed) produces a `Receipt`, signed by the agent
key: `v`, `id`, `ts`, `protocol` (`x402` or `mpp`), `card`, `agent`, `payTo`, `amount` (USDC base
units), `asset`, `network`, optionally `url`, `status` (`settled`, `denied` or `failed`), `txHash`,
`reason`, and `sig`. The signature is the agent's ed25519 signature (hex) over the **canonical
JSON**: keys sorted recursively, no whitespace, `sig` left out. `verifyReceipt(receipt)` checks it
against the receipt's own `agent` key and never throws; `signReceipt`, `canonicalReceipt` and
`receiptId` are exported too.

Pass `onReceipt` to `pay()` to collect receipts. `appendReceipt(stateDir, r)` (Node) appends one to
the ledger `<stateDir>/receipts.jsonl`; the state directory is `~/.mooring`, or `$MOORING_HOME` when
set (`defaultStateDir()`), and also holds the guard counters and the `stop` file. The CLI records
every attempt there:

```sh
mooring receipts export --csv     # id,ts,protocol,card,agent,payTo,amount,asset,network,url,status,txHash,reason,sig
mooring receipts export --json --since 2026-11-01T00:00:00Z --card C…
mooring receipts verify           # verified <n> receipts, or: bad signature: <id> (exit 1)
```

### Denial reports

`pay()` takes `report?: { url?, fetch?, onError? } | false`, off by default. When set, the signed
receipt of each denied payment is POSTed to `<report.url | appUrl | https://app.mooring.live>/api/cards/<card>/denials`
with `content-type: application/json` and a 3 s timeout. The request is not awaited; a failure goes
to `onError` or is ignored, and `pay()` rejects with the same error either way. The CLI
(`--no-report` to opt out), the agent kit and the MCP server turn it on unless
`MOORING_REPORT_DENIALS=0`. The CLI and the kit report to `https://app.mooring.live`; the MCP server
honours `MOORING_APP_URL`.

The app stores a report only when the signature is valid, the timestamp is within 10 minutes of its
own clock, the card is indexed and the signing key is the card's current signer; the body is limited
to 8 KiB and each IP to 60 reports per minute. Stored refusals are visible to the card's signed-in
owner only, and can trigger an alert. Answers and alert setup: [alerts.md](alerts.md#denial-reports).

#### What a denial report contains

When a payment is denied (by the card's policy or by a local guard cap or stop switch), its signed
receipt is sent to the Mooring app so the card owner can be alerted. The report is that receipt:

- the card and the agent's address (public key), with the agent key's signature over the receipt
- the merchant (`payTo`), the asset, the amount in USDC base units, the network and the protocol
- the seller URL without its query string or fragment, when the request had an http(s) URL
- the reason and the timestamp, with the receipt's id, version and `denied` status

It never contains the request body or headers, or any secret key. Settled and failed payments are
not reported.

## Known limits

- **The pre-check is advisory, not authoritative.** It is a local mirror of the policy, evaluated
  against the card state a moment before signing. The card contract is the only authority, and it
  runs again at settlement. The pre-check exists to refuse the obvious cases without spending an
  agent signature or a facilitator round-trip — never to replace `__check_auth`. Disabling it
  (`precheck: false`, `--no-precheck`) removes a convenience, not a control.
- **Concurrent payments can both pass verify, and one will fail at settle.** Two payments
  simulated against the same card state both look affordable; the second executes against the
  state the first already wrote and is rejected on-chain. The client reconciles the settlement hash
  with the RPC and, for a transaction the ledger really did reject whose diagnostics name the card,
  reports `CardPolicyDenied` at stage `settle` — a policy denial, not a transient error. This is
  visible on testnet in the D1 race evidence (`docs/testnet.md`): the second transaction failed
  with contract error #8 `OverBudget` and had no effect on the card's `spent`.
- **One `createMooringClient` instance is single-flight.** x402's hook contexts carry no request
  identity, so a denial recorded by one in-flight payment cannot be told apart from another's.
  Build one client per payment — or use `createMooringFetch`, which creates a fresh client and
  denial scope on every call, so concurrent requests through the same returned `fetch` cannot
  observe each other's denials.
- **Muxed (`M…`) destinations are not payable.** x402's own destination validation accepts `M`
  addresses, but a Soroban `Address` does not exist for them: building the transfer throws
  `Unsupported address type`. A card pays `G…` and `C…` destinations only — which is also all the
  card's allowlist can hold.
- **About every 30 days (and about 6 days after a restore), one call cannot go over x402.** The card's instance and the card code each
  have a TTL, and the code entry is shared by every card. A call extends an entry only when that entry
  has less than 17 280 ledgers (≈1 day) left, then to 518 400 (≈30 days), and the transfer that does
  it carries the rent. The first call from any card after the shared code crosses the threshold pays
  the most, so this is not limited to idle cards; an earlier call extends nothing. An entry left unused
  until its TTL runs out is archived, and restoring it costs rent in the same way. The facilitator
  sponsors x402 fees and refuses this one:
  `payment rejected: invalid_exact_stellar_payload_fee_exceeds_maximum`, which `explainDenial` reports
  as `fee_ceiling`. Nothing was submitted and the card was not debited; retrying over x402 fails the
  same way. **Fix:** make one agent-paid MPP payment, or have the owner restore or extend both
  the card instance (`stellar contract restore`/`extend --id C…`) and the shared card code
  (`--wasm-hash`), then retry; `stellar ledger entry fetch` shows both TTLs. Whoever pays needs the XLM: ≈24.45 XLM of rent on testnet
  in tx `03696f9df6ce41de54e75e82c83befcd3aa1511d43b2d0172c59d207f7b77be7`, which restored both
  entries; it varies with entry size, ledgers and ledger prices. Check both TTLs with
  `stellar ledger entry fetch` ([commands](mainnet-runbook.md#9-monitoring)), and the fee with
  `mooring preflight --card`. Details: [mainnet-runbook.md](mainnet-runbook.md#the-fee-ceiling-and-card-ttl).
- **Testnet only.** Not audited, not on mainnet. Testnet resets quarterly; re-run
  `scripts/testnet/deploy.sh` afterwards.

## Evidence

`docs/testnet.md` records the D2 run end to end: a `$0.001` `GET /weather` paid from the card and
settled on-chain (tx `bc1b78eb2c0f4112d47f8faed70f608429a383d38a24f67ddda72f64453ccbba`), the
card's `spent` moving `0 → 10000` by exactly the price, and three denial scenarios — `precheck`
(`over_per_tx_cap`), `simulate` (`not_allowlisted`, contract error #6), and what OZ Channels
itself answers for the same payload (`invalid_exact_stellar_payload_simulation_failed`).

It was re-run unchanged after the D2 review fixes (shorter auth-entry expiry, CAP-71 runtime
guard, settle reconciliation) and passed end to end again — tx
`4b2fcd1f9dfad53819bab1a012c0a0c4294399f0dd6a5bd258206c054102c5ff`, `spent` `10000 → 20000`, no
`signature_expiration_too_far` and no credential-guard failure.

Reproduce with `npm run e2e` (needs an OZ API key, a funded card, and `deployed.testnet.json`;
`scripts/testnet/reset-policy.sh` first only if the card's `remaining` has run down). The e2e
spends real testnet USDC and is never run in CI.
