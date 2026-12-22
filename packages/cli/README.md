# @mooring-live/cli

[![npm](https://img.shields.io/npm/v/%40mooring-live%2Fcli)](https://www.npmjs.com/package/@mooring-live/cli)

Command-line companion to [`@mooring-live/x402-client`](https://www.npmjs.com/package/@mooring-live/x402-client):
generate an agent key, inspect a Mooring spending card, and pay an [x402](https://x402.org)-protected
API from it. A card is a Soroban custom account on Stellar that holds USDC and enforces a periodic
budget, a per-payment cap, a merchant allowlist and an expiry inside its authorization path.

Apache-2.0. **Stellar testnet only** — not audited, not on mainnet.

```sh
npm i -g @mooring-live/cli

mooring keygen --hex                        # a new agent keypair (--hex prints the signer bytes)
OWNER_SECRET=S… mooring create --label ops-agent --signer G… --budget 5 --period 1d
mooring status --card C… --json             # label, policy, period, remaining budget, allowlist
AGENT_SECRET=S… mooring pay https://api.example.com/weather --card C…
mooring preflight --card C… --merchant G… --amount 0.001   # simulate a payment; nothing is submitted
mooring guard --card C…                     # local spend counters and caps
mooring stop --reason "investigating"       # no payment is signed until `mooring resume`
mooring receipts export --csv               # the signed receipt ledger
```

`mooring create` deploys a card through the Mooring factory, signed by the **owner** key in
`OWNER_SECRET` (`--owner-secret-env` to read another variable). It picks the next unused deployer
salt for that owner — the same derivation the web app uses — so the card shows up at
https://app.mooring.live/cards for that owner on any device, with no import step. Options:
`--max-per-tx` (default: the budget), `--expiry` (`+30d` default, `+12h`, or an ISO date),
`--salt` to pin an index, `--factory`/`--token` to target another deployment, `--json` for
machine-readable output (card address, salt index, tx hash). Fund the card by sending USDC to its
address; the allowlist is managed in the app.

`mooring pay <url> --card C…` pays an x402 **or** MPP charge seller (one `pay()`), inside the local
guard's caps. On success it prints:

```
HTTP 200
Protocol: x402
Settlement: <tx hash> (stellar:testnet)
Receipt: <id>
<response body>
```

`--json` prints `{ protocol, settlement, receipt }` instead of the body. A refusal prints what
happened, why and what to do next:

```
Refused: The merchant is not on the card's allowlist [not_allowlisted at precheck]
This merchant is not on the card's allowlist.
Next: Ask the card owner to allow this merchant.
Allow it: https://app.mooring.live/allow?card=C…&url=…
```

(For a refusal by the card, `Refused:` ends in `[<reason> at <stage>]` for scripts. `Allow it:` appears only
for an unlisted merchant.) A refusal by the card's policy exits with code
**2**, so a script can tell a refused payment from a broken one. A refusal by the local guard happens
before anything is signed; its `Refused:` block follows this first line:

```
refused before signing: <reason> (<attempted> USDC attempted, limit <limit>)
```

and also exits **2**. An MPP charge the seller does not sponsor is paid in network fees by the
agent account, so that account must exist and hold XLM (testnet: friendbot). When it does not,
`mooring pay` prints the `agent_unfunded` block, whose `Next:` line carries the friendbot link for
that account, and exits **1**. `--no-precheck` skips the local policy mirror (the card still enforces
on-chain); `--agent-secret-env <NAME>` reads the secret from a different variable; `--network` and
`--rpc` (or `MOORING_RPC_URL`) select the network.

Local caps, in decimal USDC: `--daily-cap`, `--total-cap`, `--max-per-tx`. Precedence: flags, then
`mooring.guard.json` in the working directory (`{ "dailyCap": "5", "totalCap": "50", "maxPerTx": "0.5" }`),
then `MOORING_DAILY_CAP`, `MOORING_TOTAL_CAP`, `MOORING_MAX_PER_TX`. `--no-guard` pays without the
guard (no caps, no stop switch); receipts are still recorded. Concurrent `mooring` processes share the
counters through `spend.lock` in the state directory, replaced after 30 s when its holder crashed; a
process stalled for more than 30 s while holding it can still remove its successor's lock.

## Preflight

`mooring preflight` checks a network, and optionally one card's payment on it, by reads and
simulations only. It never submits a transaction.

```sh
# Testnet, with a card. AGENT_SECRET makes the flow check enforcing.
AGENT_SECRET=S… mooring preflight --card C… --merchant G… --amount 0.001

# Pubnet: chain, asset and facilitator. There is no Mooring card there yet.
mooring preflight --network stellar:pubnet --allow-pubnet --rpc https://your-pubnet-rpc.example
```

The report has four sections:

- **Chain**: RPC health, latest ledger, protocol version, Soroban inclusion fee (p50, p90, max).
- **Asset**: the network's USDC contract, with its `name`, `symbol` and `decimals`.
- **Facilitator**: `GET <facilitator>/supported` (`--facilitator <url>` checks another one). `OZ_API_KEY`,
  when set, is sent as a Bearer token to `https://channels.openzeppelin.com` only; for a custom
  facilitator elsewhere the report notes that the key was not sent. A `401` counts as reachable.
- **Flow** (with `--card`): the local policy check of `--merchant` and `--amount`, then the simulated
  transfer with its resource fee.
  - *Unsigned*, without an agent key: the card's `__check_auth` does not run, so a refusal by the card
    cannot be observed. The unsigned flow section is not a fee estimate.
  - *Enforcing*, when `AGENT_SECRET` (or the variable named by `--agent-secret-env`) is set: the
    authorization is signed, valid for 12 ledgers (about a minute), and simulated with the card's
    policy enforced. This mode adds the fee estimate (inclusion p50 + resource fee). The signed authorization is sent to your RPC provider for that simulation, so
    use one you trust.

`--json` prints the same report as JSON. The exit code is **0** when every attempted section
succeeded and **1** otherwise; a refusal by the card is reported, not a failure.

### Pubnet is locked

`status`, `pay`, `create` and `preflight` refuse `--network stellar:pubnet` with exit code **1**:

```
pubnet_locked: stellar:pubnet is behind a flag until the audit: set MOORING_ALLOW_PUBNET=1. There is no Mooring factory on pubnet; cards cannot be created there yet.
```

`--allow-pubnet` or `MOORING_ALLOW_PUBNET=1` unlocks it, together with an explicit RPC URL (`--rpc` or
`MOORING_RPC_URL`); without one the command prints `rpc_required: …` and exits **1**.

## Guard and receipts commands

State lives in `~/.mooring`; `MOORING_HOME` overrides it.

- `mooring stop [--reason <text>] [--card C…]` stops every payment, or one card's, by writing the
  `stop` file. `mooring resume [--card C…]` lifts it.
- `mooring guard --card C… [--json]` prints today's and total spend, open reservations, caps and
  the stop state.
- `mooring receipts export --csv|--json [--since <iso>] [--card C…]` writes the ledger
  (`~/.mooring/receipts.jsonl`) to stdout.
- `mooring receipts verify [<file>]` checks every receipt's agent signature (default: the ledger);
  it prints `verified <n> receipts`, or `bad signature: <id>` and exits 1.

## What a denial report contains

When a payment is denied (by the card's policy or by a local guard cap or stop switch), its signed
receipt is sent to the Mooring app so the card owner can be alerted. The report is that receipt:

- the card and the agent's address (public key), with the agent key's signature over the receipt
- the merchant (`payTo`), the asset, the amount in USDC base units, the network and the protocol
- the seller URL without its query string or fragment, when the request had an http(s) URL
- the reason and the timestamp, with the receipt's id, version and `denied` status

It never contains the request body or headers, or any secret key. Settled and failed payments are
not reported. Turn it off with `mooring pay --no-report` or `MOORING_REPORT_DENIALS=0`.

## More

Cards are managed by their owner in the web app at https://app.mooring.live (`mooring create` makes one from a script).
Integration guide, error semantics and facilitator constraints:
[`docs/x402-integration.md`](https://github.com/berkay1532/mooring/blob/main/docs/x402-integration.md).
