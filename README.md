# Mooring

[![@mooring-live/x402-client](https://img.shields.io/npm/v/%40mooring-live%2Fx402-client?label=%40mooring-live%2Fx402-client)](https://www.npmjs.com/package/@mooring-live/x402-client) [![@mooring-live/cli](https://img.shields.io/npm/v/%40mooring-live%2Fcli?label=%40mooring-live%2Fcli)](https://www.npmjs.com/package/@mooring-live/cli) [![create-mooring-agent](https://img.shields.io/npm/v/create-mooring-agent)](https://www.npmjs.com/package/create-mooring-agent) [![@mooring-live/mcp](https://img.shields.io/npm/v/%40mooring-live%2Fmcp?label=%40mooring-live%2Fmcp)](https://www.npmjs.com/package/@mooring-live/mcp)

**Programmable spending allowances for AI agents on Stellar.**

Mooring lets you delegate spending to an autonomous agent with hard, on-chain
limits. Each spending-policy **card** is a native Soroban custom account
(`__check_auth`) that holds USDC and enforces policy at the authorization
boundary — a periodic budget, a merchant allowlist, and an expiry — so an agent
can pay for [x402](https://x402.org)-protected services **per request** while
over-budget, unauthorized, or expired attempts are rejected on-chain.

Non-custodial throughout: funds live in the card under the owner's control; no
third party ever holds them.

## Why Stellar

- **Native account abstraction.** Soroban custom accounts put the spending
  policy *inside* the authorization path — no separate allowance ledger to keep
  in sync.
- **Contract-native authorization.** A contract can authorize a specific call
  natively, so an agent-signed payment is gated by the card's policy at
  settlement.
- **Sub-cent fees.** Per-request micropayments are economically viable.
- **USDC first-class** via the Stellar Asset Contract; optional passkey
  (secp256r1) signers for real card UX.

## Status

Active development, **Stellar testnet only** — not audited, not on mainnet.

The card contract, the x402 integration and the web app (the first month) are delivered. **Second month:**
the MCP server, owner alerts and the pubnet preflight have shipped; mainnet follows the audit
([mainnet runbook draft](docs/mainnet-runbook.md)).

- **Card contract** (`contracts/card`) — implemented: `__check_auth` policy
  enforcement (periodic budget, per-tx cap, merchant allowlist, expiry,
  frozen/cancelled), owner operations including the on-chain `label`
  (`set_label`), `info()` view. Unit-tested.
- **Factory** (`contracts/factory`) — implemented: deterministic
  `create_card(label, …)` with an owner-bound salt, `card_created` event.
- **Testnet deployment v2** — `scripts/testnet/deploy.sh` deploys the labelled
  factory and card; `scripts/agent` signs card authorization entries and
  submits payments. See `docs/testnet.md`.
- **x402 integration** — implemented: `@mooring-live/x402-client` (the card pays
  x402-protected APIs, with a local policy pre-check and typed denials),
  the `mooring` CLI, and an example `@x402/express` merchant server. A card
  payment settled on testnet through the OpenZeppelin Channels facilitator;
  see `docs/x402-integration.md` and the D2 evidence in `docs/testnet.md`.
- **Web app** (`apps/web`) — built: connect Freighter, create and fund cards, live
  budget and balance, freeze / unfreeze / withdraw / cancel, rename, policy edit,
  merchant allowlist, agent signer rotation. Covered by unit tests and
  Playwright flows in CI. Live at https://app.mooring.live — see [`docs/web-app.md`](docs/web-app.md).
  The manual testnet checklist (hashes + screenshots) ran on 2026-09-25.
- **Example seller** (`apps/seller`) — Mooring's hosted reference seller at `api.mooring.live`: one paid quote over x402 (`/quote`) and over MPP charge with a card-aware verifier (`/quote/mpp`); see [`docs/seller.md`](docs/seller.md).
- **Indexer** (`apps/web/lib/indexer`, Neon Postgres) — built: every card an owner created from any
  client, a per-card activity feed with tx hashes, verified merchant names across devices; `docs/indexer.md`.
  On top of it: owner alerts by e-mail or webhook and CSV export; [`docs/alerts.md`](docs/alerts.md).
- **Agent kit** (`packages/create-mooring-agent`) — `npx create-mooring-agent`: a small TypeScript agent that pays a service from a card through `pay()` (x402 or MPP charge), with local caps and a signed receipt ledger.
- **Evidence package** — delivered: `docs/testnet.md` (D1–D3 hashes), `docs/web-app.md` (checklist + screenshots), CI on every PR.

## Quickstart

Scaffold an agent that pays Mooring's hosted example seller from a card:

```sh
npx create-mooring-agent my-agent
```

Then:

1. Create and fund a card at https://app.mooring.live and generate an agent key there (or `mooring keygen`); register the key as the card's signer.
2. Copy `.env.example` to `.env` and fill `MOORING_CARD` and `AGENT_SECRET`; fund the agent account with a little XLM on testnet (friendbot) for MPP fees.
3. `npm install && npm run pay`

`npm run pay` pays `https://api.mooring.live/quote` (0.001 USDC over x402) through `pay()`, inside
local caps, and records a signed receipt. See [`packages/create-mooring-agent`](packages/create-mooring-agent/README.md).

## Use a card from Claude Code (MCP)

Give Claude Code a card: it can list paid services, read its budget and pay x402 and MPP APIs.

```sh
claude mcp add \
  --env MOORING_CARD=C... \
  --env MOORING_AGENT_SECRET=S... \
  --transport stdio mooring -- npx -y @mooring-live/mcp
npx skills add berkay1532/mooring --skill mooring -a claude-code   # optional skill; Node 22.20+
```

The server runs locally, caps spending at 1 USDC per day by default on top of the card's on-chain policy,
and honours `mooring stop`. Setup, tools and troubleshooting: [`docs/mcp.md`](docs/mcp.md).

## Pay an API from a card

```ts
import { Keypair } from "@stellar/stellar-sdk";
import { CardPolicyDenied, createMooringFetch, getSettlement } from "@mooring-live/x402-client";

const fetchWithPayment = createMooringFetch({
  card: "CAJPWJBF…AHCJ",                                 // card contract address (the payer)
  agent: Keypair.fromSecret(process.env.AGENT_SECRET!),  // the card's registered signer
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

Or from the CLI (`npm i -g @mooring-live/cli`, or from the workspace after `npm ci && npm run build`
with `alias mooring="node $PWD/packages/cli/dist/index.js"`):

```sh

mooring keygen --hex                        # a new agent keypair (--hex prints the signer bytes)
mooring status --card C… --json             # label, policy, period, remaining budget, allowlist
AGENT_SECRET=S… mooring pay http://localhost:3001/weather --card C…
```

A policy denial exits with code 2 and prints what was refused, why and what to do
next. A `not_allowlisted` denial also prints an `Allow it:` link that opens the approval screen in the web app. See [`packages/x402-client/README.md`](packages/x402-client/README.md) and
[`docs/x402-integration.md`](docs/x402-integration.md) — which also covers running
the example merchant server in `examples/merchant-server`.

## Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Rust | 1.96 | pinned in `rust-toolchain.toml` |
| `wasm32v1-none` target | — | installed by the toolchain file |
| `stellar` CLI | ≥ 26 | required by `make build` (the factory needs `stellar contract build`) |
| `jq` | any | used by the testnet scripts |
| Node.js | 20+ | for the npm workspaces (`packages/*`, `examples/*`, `scripts/agent`) |

## Build and test

```sh
make build   # card wasm (cargo) + factory wasm (stellar contract build)
make test    # make build, then cargo test --workspace
make lint    # cargo fmt --check + clippy -D warnings
```

The TypeScript workspaces (`packages/*`, `examples/*`, `scripts/agent`) build and
test from the repo root:

```sh
npm ci
npm run build      # @mooring-live/x402-client, then @mooring-live/cli, then the rest
npm run typecheck
npm test           # unit tests (vitest); no network
```

The scripts under `scripts/testnet`, `npm run pay|race` and `npm run e2e` submit
real testnet transactions; they are never run in CI.

## Documentation

- [`docs/instaward-evidence.md`](docs/instaward-evidence.md) — SCF Instaward #2 evidence index (one entry per SOW row).
- `docs/design.md` — architecture and product scope
- `docs/spike-w1-auth-mechanism.md` — why the card authorizes a plain SAC `transfer`
- `docs/x402-integration.md` — how a card pays an x402 API: flow, denial semantics, setup
- [`docs/mcp.md`](docs/mcp.md) — using a card from Claude Code and other MCP hosts
- `docs/testnet.md` — deployment, payment walkthrough and testnet evidence
- `docs/web-app.md` — the web app: screens, architecture, configuration, deployment,
  manual testnet checklist
- `packages/x402-client/README.md` — the agent-side client package (x402, MPP charge, guard rails, receipts)
- [`docs/alerts.md`](docs/alerts.md) — spending and refusal alerts, webhook verification, CSV export and setup
- `docs/seller.md` — the hosted example seller (`apps/seller`, `api.mooring.live`)
- [`docs/mainnet-runbook.md`](docs/mainnet-runbook.md) — draft mainnet deployment runbook, not executed; the audit precedes it
- `docs/upstream/stellar-mpp-sdk-contract-payers.md` — the upstream patch that lets `@stellar/mpp` servers accept card payers

## License

Apache-2.0 — see [LICENSE](LICENSE).
