# Mooring web app (D3)

The owner-facing application for Mooring cards: connect a Stellar wallet, create and fund
cards, watch each card's budget live, and run every owner operation on-chain. It lives in
`apps/web` (`@mooring/web`) and talks to the card contract and the factory directly over
Soroban RPC — the app holds no owner or agent keys. Its optional server side (the
[indexer](#indexer-activity-feed-discovery-merchant-names) and [alerts](#alerts)) never
writes to the chain: it reads it, sends notifications, and stores what they need — indexed history,
agents' denial reports, and the e-mail addresses, webhook URLs and webhook secrets of alert settings.

Two keys, two roles:

- **Owner** — a Stellar account in Freighter. Creates cards, funds them, edits policy,
  freezes, rotates the signer, withdraws, cancels. Signs every write in the app.
- **Agent** — the agent's own ed25519 keypair. The card stores the **public** key; the secret
  lives where the agent runs. **The app never generates, stores or sees an agent secret** — the
  owner pastes the agent's public key (`G…`). An owner without one runs `mooring keygen`
  (`packages/cli`), which prints the keypair once, in the owner's own terminal.

## Screens

| Route | What it does |
|---|---|
| `/` | Connect. Detects Freighter, explains what the wallet is for when it is missing, and blocks with a single notice when Freighter is on the wrong network. Goes to `/cards` on success. |
| `/cards` | My cards. 3D carousel (selected card centred) or list view, plus the selected card's details: balance, remaining this period, per-tx cap, expiry, policy, merchants, agent signer, danger zone. Owner actions: fund, freeze/unfreeze, withdraw, cancel, rename (`set_label`), edit policy, add/remove merchant, rotate signer. "Add existing card" imports a card by address. |
| `/cards/new` | New card wizard: Policy → Agent & merchants → Confirm, with a live preview card. Creates the card through the factory, then adds each merchant. |
| `/allow` | Approval screen for a denial link: `/allow?card=<C…>&url=<service url>`. Verifies the address runs the Mooring card WASM and that the connected wallet owns it, resolves the service server-side and offers a single `Allow <host>` confirmation; nothing in the link decides the address that is signed. See [Adding a merchant by URL](#adding-a-merchant-by-url). |
| `/dev/gallery` | Visual gallery of the design-system primitives and every card state. 404s in a production build unless `NEXT_PUBLIC_WALLET=mock`. |

Card discovery has no indexer behind it: the factory derives a card address from
`sha256(owner_xdr ‖ salt)`, so the app probes `salt = 0, 1, 2, …`, derives each address the way
the factory does, and checks existence with `getLedgerEntries`. Cards created **before** the app
existed used a random salt — the live v2 card `CBOOOQDW4YA7JHDW4ELMKRFUUBJFBOJZGB4IXZJTHSAGUE4TWKJXUH5W`
among them — so those are not auto-discovered. Import them once with **Add existing card**; the
app verifies on-chain that the address is a Mooring card owned by the connected account. It
first reads the contract's instance entry and requires its WASM hash to equal
`NEXT_PUBLIC_CARD_WASM_HASH`, and only then reads `info()`: any contract can answer `info()`
with any owner, so the owner field means nothing until the code is known to be Mooring's.

## Architecture

```
apps/web/
  app/            App Router routes (/, /cards, /cards/new, /dev/gallery), fonts, providers
  components/
    ui/           Button, Field, Modal, Sheet, Toggle, Pill, Stat, Toast, TxToast
    card/         MooringCard (3 sizes x 4 states), CardCarousel, CardList
    cards/        details sections: policy, merchants, agent, danger zone, fund, modals
    wizard/       wizard steps and the live preview card
    layout/       HeaderBar, WalletBadge, NetworkGuard, GrainOverlay
  lib/
    wallet/       WalletAdapter interface + Freighter and mock implementations, React context
    chain/        RPC client, card/factory/SAC calls, salt derivation, discovery, error table
    query/        React Query client, keys, read hooks, the write action state machine
    format/       USDC, durations, addresses
  e2e/ test/      Playwright specs and vitest unit/component tests
packages/contracts-ts/   generated TypeScript bindings for the card and factory contracts
```

**Wallet adapter.** `lib/wallet/types.ts` defines the whole surface the app needs:
`connect()`, `disconnect()`, `address`, `network`, `signTransaction(xdr, …)`, plus a `ready`
state so nothing is clickable before the adapter has answered. `freighter.ts` implements it over
`@stellar/freighter-api` 6 and throws typed `{ code, message }` errors that keep Freighter's
numeric code. `mock.ts` implements the same interface for tests and is selected only by
`NEXT_PUBLIC_WALLET=mock`. A Stellar Wallets Kit adapter would implement this interface and
nothing else in the app would change.

**Chain layer.** `lib/chain` owns the RPC client, the read calls (`info()`, `merchants()`, the
USDC SAC balance), the transaction builders for every owner operation, the factory salt
derivation (verified against a Rust test vector in `contracts/factory`), and `errors.ts`, which
translates Freighter rejections, RPC failures and card contract errors 1–13 into a title, a
detail and a next step.

**Query hooks.** React Query. Card summaries refetch every 30 s; the selected card's details
every 10 s while the tab is visible. Every write invalidates the affected queries after
confirmation — never optimistically.

**Action state machine.** One hook, `useContractAction`, drives every write:
`idle → preparing → signing → submitted → confirmed | failed`. It simulates once, detects a
failed simulation before asking for a signature (so a policy violation never reaches the
wallet), fails fast on `TRY_AGAIN_LATER`, and cancels cleanly if the component unmounts. Each
write gets its own toast in one global stack (bottom-right, `TxToastProvider` in
`app/providers.tsx`, so toasts survive navigation): the four-step progress while in flight,
with a collapsed **Details** toggle showing the contract, function, arguments and envelope XDR
before the wallet prompt; the hash and an explorer link once confirmed (dismissed after 10 s);
the translated error on failure (kept until closed). Modals and sheets close themselves on
confirmation; while a write is in flight their form is disabled and the primary button says
what it waits for. Only one action per card can be in flight; the rest are disabled while it
runs.

**Generated bindings.** `packages/contracts-ts` holds `stellar contract bindings typescript`
output for the card and factory, pinned to the workspace's exact `@stellar/stellar-sdk` 17.4.0.
CI regenerates them from the freshly built WASM and fails if the committed files drifted.

## Configuration

Copy `apps/web/.env.example` to `apps/web/.env.local`. Every value is read once in
`lib/config.ts`, which refuses to render the app if one is missing.

| Variable | Testnet value |
|---|---|
| `NEXT_PUBLIC_STELLAR_NETWORK` | `stellar:testnet` (or `stellar:pubnet`, see [Pubnet build](#pubnet-build)) |
| `NEXT_PUBLIC_ALLOW_PUBNET` | unset; `1` unlocks `stellar:pubnet` |
| `NEXT_PUBLIC_RPC_URL` | `https://soroban-testnet.stellar.org` |
| `NEXT_PUBLIC_NETWORK_PASSPHRASE` | `Test SDF Network ; September 2015` |
| `NEXT_PUBLIC_FACTORY_ADDRESS` | `CBMSK4OSNLBEXTJWNEWX422RPVDEUNFEWADTSPECGBI26ESDYW65AUSE` (deployment v2). May be empty only on a pubnet build. |
| `NEXT_PUBLIC_USDC_SAC` | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| `NEXT_PUBLIC_CARD_WASM_HASH` | `158b6acf3cde928e2c9c18c9e0f79fd29f7b847b7c73908c3972ef923c85d20f` (deployment v2 card WASM, `card_wasm_hash` in `deployed.testnet.json`). A contract is treated as a card — its `info()` trusted — only when its instance runs this code. |
| `NEXT_PUBLIC_DOCS_URL` | link shown in the header; defaults to `docs/x402-integration.md` on GitHub |
| `NEXT_PUBLIC_WALLET` | `freighter` (default). **`mock` is for tests only** — it replaces the wallet with an in-memory stub and unlocks `/dev/gallery`. Never set it on a deployment. |

These are `NEXT_PUBLIC_*` variables, inlined at build time. `lib/config.ts` spells each
`process.env.NEXT_PUBLIC_…` read out in full on purpose: a dynamic lookup is not inlined by
Next.js and the production bundle would throw on load while `next dev` kept working.

Server-side features are optional and switched on by further variables; without them the app still
runs.

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | Turns the indexer on ([indexer.md](indexer.md)). |
| `CRON_SECRET` | Protects `GET /api/indexer/tick`. |
| `MOORING_AUTH_SECRET` | At least 32 random bytes; enables owner sign-in and alert settings. |
| `RESEND_API_KEY` | Enables alert e-mails. |
| `ALERT_FROM_EMAIL` | Sender of alert e-mails; defaults to `Mooring <alerts@mooring.live>`. |
| `NEXT_PUBLIC_APP_URL` | Origin used in alert links; defaults to `https://app.mooring.live`. |

### Pubnet build

`NEXT_PUBLIC_STELLAR_NETWORK=stellar:pubnet` takes effect only with `NEXT_PUBLIC_ALLOW_PUBNET=1`.
Without the flag, or with an unknown network, the app uses the whole testnet set (network, RPC,
passphrase, factory, USDC) instead of mixing the two, and a banner on every page says so. With the
flag, the RPC URL, passphrase and USDC contract are taken from the variables, and
`NEXT_PUBLIC_FACTORY_ADDRESS` may be empty because Mooring's factory is not deployed on mainnet yet:
the banner says that, the wizard's create step is disabled, and the indexer routes answer
503 `{ "error": "no_factory" }`.

## Run locally

```sh
npm ci
npm run build -w @mooring/contracts-ts -w @mooring-live/x402-client   # workspace deps the app imports
cp apps/web/.env.example apps/web/.env.local
npm run dev -w @mooring/web                                      # http://localhost:3000
```

Connect Freighter, switch it to testnet, and the app is live against the deployment in
`docs/testnet.md`.

## Tests

```sh
npm run typecheck -w @mooring/web    # tsc --noEmit
npm test -w @mooring/web             # 244 unit + component tests (vitest, jsdom)
npm run build:web -w @mooring/web    # next build (needs the env vars; CI sources .env.example)
npm run e2e -w @mooring/web          # 19 Playwright flows (chromium)
```

Nothing above touches testnet. Playwright builds and serves the app itself with
`NEXT_PUBLIC_WALLET=mock` and intercepts every Soroban RPC call, so the flows — connect, empty
state, carousel and list, the wizard through to confirm, error notices, and an axe accessibility
pass — run offline. The `web` job in `.github/workflows/ci.yml` runs all four steps on every
pull request and uploads the Playwright report when it fails.

## Deploy (Vercel)

The app is a normal Next.js 15 project inside an npm-workspaces monorepo, so the build has to
run from the repo root (it builds `@mooring/contracts-ts` and `@mooring-live/x402-client` first).
`apps/web/vercel.json` carries exactly that install and build command; the rest is project
settings.

**Status: deployed.** Production is live at https://app.mooring.live — custom domain `mooring.live`
(registered at Namecheap, A/CNAME records to Vercel; `www` redirects to the apex; the Vercel-provided
`mooring-web.vercel.app` alias keeps working) — (Vercel project `mooring-web`,
root directory `apps/web`, deployed 2026-09-14 with `vercel deploy --prod`). The steps below
reproduce the setup; the project's `NEXT_PUBLIC_*` values match `apps/web/.env.example`
(`NEXT_PUBLIC_WALLET` is deliberately unset in production, so the mock adapter is excluded from
the bundle and `/dev/gallery` returns 404).

```sh
npx vercel login                       # owner's account; opens a browser
npx vercel link                        # from the repo root; project name e.g. mooring-web
                                       # set Root Directory = apps/web when asked
                                       # (or later: Project Settings -> Build & Deployment)

# the eight NEXT_PUBLIC_* values from apps/web/.env.example, for production and preview
# (NEXT_PUBLIC_APP_URL is empty there; use https://app.mooring.live):
for v in NEXT_PUBLIC_STELLAR_NETWORK NEXT_PUBLIC_RPC_URL NEXT_PUBLIC_NETWORK_PASSPHRASE \
         NEXT_PUBLIC_FACTORY_ADDRESS NEXT_PUBLIC_USDC_SAC NEXT_PUBLIC_CARD_WASM_HASH \
         NEXT_PUBLIC_DOCS_URL NEXT_PUBLIC_APP_URL; do
  npx vercel env add "$v" production
  npx vercel env add "$v" preview
done
# do NOT set NEXT_PUBLIC_WALLET — it must stay unset so the app uses Freighter.

npx vercel deploy --prod
```

Project settings that matter:

- **Root Directory** `apps/web`, with "Include files outside of the Root Directory" enabled —
  the build needs the workspace root's `package-lock.json` and `packages/*`.
- **Framework preset** Next.js; install and build commands come from `apps/web/vercel.json`.
- **Production branch** `main`; every pull request gets a preview deployment.
- `app.mooring.dev` can be attached once DNS is ready; until then the Vercel URL is canonical.

`.vercel/` (the local link and project id the CLI writes) is git-ignored and must never be
committed.

**Deployed URL:** https://app.mooring.live — verified after deploy: `/`, `/cards` and `/cards/new` return 200, the factory address is inlined in the client chunks, and `__mooringMock` is absent.

The same build runs locally and in CI, so a failure here would be a Vercel configuration
problem, not an application one:

```sh
set -a && source apps/web/.env.example && set +a
npm run build:web -w @mooring/web
```

## Manual testnet checklist

Playwright covers the flows against a mocked wallet and mocked RPC. This checklist covers what
it cannot: the real Freighter extension signing real transactions against the testnet
deployment. **It has not been run yet** — every hash and screenshot cell below says `pending`,
and the repository owner fills them in from their own machine. Nothing in this table is
simulated or estimated.

### How to run it

1. The owner account is `mooring-owner`
   (`GCJJNZTF44SEINHOM4TFNGQDQ5ET4TGQOZL6Y2EZ2YNTKBASZESMKKBD`), the owner of the v2 card in
   `docs/testnet.md`. Print its secret **on the owner's own machine** with
   `stellar keys show mooring-owner` and import it into Freighter with "Import secret key".
   Never paste that secret into this repository, a chat, an issue, or any web page other than
   the Freighter extension itself.
2. Switch Freighter to **Testnet**.
3. The owner already holds the USDC trustline added during the v2 migration
   (`4c2ba4228933140e5ddd70cbc11c404649398c842240d0d7eaaec2820332f002`), which `withdraw` and
   `cancel` need. If a different account is used, add the trustline first.
4. **The owner wallet must hold at least 1.5 USDC before the checklist's "Fund 1 USDC" step**
   — the Fund sheet transfers from the owner's wallet to the card, and correctly refuses with
   "Your wallet holds 0 USDC" otherwise. On 2026-09-13 the owner was topped up with 3 USDC from
   the merchant test account (`mooring-merchant`, which holds the D2 payments).
   Note: `mooring-funder` is drained, so `scripts/testnet/fund.sh` needs a Circle testnet faucet
   top-up before it is used again.
5. Run the app against the testnet config (locally with `npm run dev -w @mooring/web`, or the
   deployed URL once it exists).
6. Take a screenshot at each step into `docs/screenshots/` using the filenames in the last
   column, and copy each transaction hash from the app's transaction status panel (or from
   Stellar Expert).

### Checklist

| Step | Expected | Tx hash | Screenshot |
|---|---|---|---|
| Connect Freighter on `/` | Wallet badge shows `GCJJ…KKBD · testnet`; redirect to `/cards` | — | [connected header, wizard route](screenshots/01-connect.jpg) |
| Wizard step 1 — label `inference-agent-2`, budget 10 USDC / day, cap 5 USDC, expiry 30 days | Live preview card updates; label accepted (≤ 32 bytes) | — | [step 1](screenshots/02-wizard-policy.jpg) |
| Wizard step 2 — paste the agent public key, add one merchant | Green tick on the key; merchant listed, max 32, deduplicated | — | [step 2, taken on a later card](screenshots/03-wizard-agent.jpg) |
| Wizard step 3 — "Create with Freighter" | `create_card` confirms; app returns to `/cards` with the new card selected — card `CCFZQBAFDJEC635N5DWJYX53GNIOOZPGO3AQXMZ7KRATMA2XVVLKIEYV` | [`ceaceb7b…c2039c`](https://stellar.expert/explorer/testnet/tx/ceaceb7bd83cebb42fa3178da035e084506d956d166ab24f0da446941fc2039c) | [My cards after the run](screenshots/04-card-created.jpg) |
| Merchant added after creation | One `add_merchant` transaction per merchant (see follow-ups) | [`f63c15d7…bffa8a`](https://stellar.expert/explorer/testnet/tx/f63c15d790289747251ba5b0d6c9a08ce97e7bed9e612facd9d0b9e20abffa8a) | [merchants 1 / 32](screenshots/05-merchant-added.jpg) |
| Fund 1 USDC from the wallet (owner must hold ≥ 1.5 USDC — see prerequisite 4) | SAC `transfer` owner → card; card balance shows `1.00` | [`a920f9ea…adbe3c`](https://stellar.expert/explorer/testnet/tx/a920f9ea4620449709a3763f14a6e393619279d609991fc7f771b9eebbadbe3c) | [card face, legacy card](screenshots/06-funded.jpg) |
| Edit policy (budget 20 USDC / day, cap 5 USDC) | `set_policy` confirms; current-period spend kept, period restarts now | [`a07e78ab…7e048a`](https://stellar.expert/explorer/testnet/tx/a07e78ab07434eaa072dab9476fd9a6628828957a8721b81207fe506067e048a) | [policy panel, legacy card](screenshots/07-policy-edited.jpg) |
| Add a second merchant | `add_merchant`; allowlist count +1 | [`f9ee9f3b…01b184`](https://stellar.expert/explorer/testnet/tx/f9ee9f3b6c5a9b4b2fe0c941d031815cfb2c94dba17b6c1ad60856885201b184) | not captured |
| Remove that merchant | `remove_merchant`; allowlist count back down | [`05068bd1…fb42c9`](https://stellar.expert/explorer/testnet/tx/05068bd1d1ac68eda7f08961fa53f573a560d87390b398017b89e124bafb42c9) | not captured |
| Rotate the signer to a second agent key (`GC3PG3W2…LNR5`) | `set_signer`; the old key stops working immediately | [`5cb87aed…58950d`](https://stellar.expert/explorer/testnet/tx/5cb87aed0a2dd75796d93ef66015520af7c096443819825329b9c991ef58950d) | not captured |
| Freeze | `freeze`; card face turns frozen (❄, seaglass), payments rejected | [`d871f707…b74bf0`](https://stellar.expert/explorer/testnet/tx/d871f707fbcfda2a37fa70060cdddb1b388686bcbf94f3f9e579389245b74bf0) | [frozen face, legacy card](screenshots/11-frozen.jpg) |
| Unfreeze | `unfreeze`; card active again | [`71cb4215…d4b1eb`](https://stellar.expert/explorer/testnet/tx/71cb421597e23b26a1abc21c3fd4333f0d3abbaea25b5bd53a4ebebed4d4b1eb) | not captured |
| `mooring pay` against this card (`/weather`, 0.001 USDC, signed with the rotated key) | HTTP 200; on-chain `spent` 0.001 USDC, balance 9.999 → 0.999 after the earlier withdraw ordering — see note | [`903567d2…1a0e9e`](https://stellar.expert/explorer/testnet/tx/903567d20e1e68491b75629b9969a87f82d719e9ba015da7355731c3d71a0e9e) | not captured (0.001 USDC is below the two-decimal display) |
| Withdraw 0.5 USDC | `withdraw`; balance drops by 0.50, owner's USDC balance rises | [`a4c244fc…4bdc15`](https://stellar.expert/explorer/testnet/tx/a4c244fc3053fb5f3f413632fb3cd28a857bb950d33162565d90d42cef4bdc15) | not captured |
| Cancel (typed confirmation) | `cancel`; state Cancelled (state = 2), balance 0 — remaining balance swept to the owner | [`2bd31d0b…245d81`](https://stellar.expert/explorer/testnet/tx/2bd31d0b8d0462a48c7c8ffb84e423cfabe653104086f25f5313e9164e245d81) | [cancelled, balance 0](screenshots/15-cancelled.jpg) |
| `mooring pay` above the per-tx cap (`/premium`, 20 USDC) | Denied locally at precheck (`over_per_tx_cap`); nothing signed or submitted | — | CLI output only |
| Frozen card paid against (2026-10-07, legacy card `CBOO…UH5W`) | `freeze` → `Denied (frozen) at simulate` with the precheck off → `unfreeze` | [`4cea427d…6ce5d9`](https://stellar.expert/explorer/testnet/tx/4cea427db6f5acf3b78f07ebd5c64c75a17d60c30933424396f3d902556ce5d9) · [`ab5d94de…4ff047`](https://stellar.expert/explorer/testnet/tx/ab5d94de677dba80e92f210a56be23a1fa85b876765320824ea4d44f584ff047) | CLI output only (see `docs/testnet.md`) |

**Run of 2026-09-25** (owner with Freighter on a local `next dev`, testnet): all eleven owner
transactions above succeeded in the order listed (Horizon history of `GCJJ…KKBD`, 17:33–17:43 UTC),
the payment settled through OZ Channels, and the over-cap payment was refused before signing. The
card's final on-chain state is `Cancelled` with a zero balance. Note on the pay row: the payment ran
before the withdraw, so the balance went 1.00 → 0.999 → 0.499 → 0 (cancel sweep). The screenshot
column links the owner's captures in `docs/screenshots/` (JPEG, 1600 px). Some were taken on the
legacy card `inference-agent` or a later card rather than on `inference-agent-2`, and a few steps
were not captured; the captions say which. The transaction hashes are the evidence for every step.

`cancel` is deliberately the last on-chain step: it is permanent and sweeps the balance, so the
`mooring pay` run sits before it. The payment step uses the agent secret that matches the
rotated signer:

```sh
npm run build
alias mooring="node $PWD/packages/cli/dist/index.js"
mooring status --card <the new card address> --json
AGENT_SECRET=S… mooring pay http://localhost:3001/weather --card <the new card address>
```

`examples/merchant-server` is the x402 endpoint; its `payTo` address must be one of the card's
merchants. See `docs/x402-integration.md` for the full payment walkthrough.

## Adding a merchant by URL

An owner adds a merchant by pasting the URL of the paid service instead of a raw `G…` address.
Both the card screen ("+ Add" in the Merchants section) and the wizard's Agent step use the same
resolver.

- **What it does.** The app's server (`POST /api/resolve-merchant`) fetches the service URL,
  reads its x402 `402 Payment Required` terms, and looks for an `exact` requirement on this
  card's network paying in this card's USDC. The preview shows the service name, price per
  request, network and the `payTo` address; **Look up** resolves, **Allow `<host>`** (card
  screen, `/allow`) or **Add to list** (wizard) confirms. A service that accepts a different
  network, token or scheme is refused with what it does accept — one line per entry,
  `<network> · <token> → <payTo>`, where the token reads `USDC` only when it is exactly this
  card's USDC contract — and no confirm button is shown.
- **Server-side limits.** The fetch runs on the server, so it is guarded against SSRF: only
  public `https:` hosts, every address a name resolves to is checked, and each redirect hop is
  re-checked (a hop to `http:` or a URL with credentials is refused: "That service redirected
  somewhere Mooring will not follow."). 10 s per hop, at most 3 redirects, and a rate limit of
  30 lookups per minute. The route only accepts a `Content-Type: application/json` body of at
  most 4 KiB.
- **Responsibility notice.** The preview always says: "Mooring only checked that this service
  accepts payments from this card's network and token. It does not vouch for the service.
  Allowing it lets your agent pay it up to the card's limits — whether to trust it is your
  decision." The wizard shows it once on the Confirm step.
- **Confirmation modal.** The preview button does not sign or add anything by itself: it opens
  a modal ("Allow `<host>`?" on the card screen and `/allow`, "Add `<host>` to the list?" in the
  wizard) showing the service name, host, price, network and the full receiving address, the
  responsibility notice, and the scope ("every payment to this address within the card's
  limits, not just this URL"). The confirm button (**Allow and sign** / **Add to list**) stays
  disabled until the owner ticks "I understand Mooring has not vetted this service and I take
  responsibility for allowing it."; the box starts unticked on every opening. The same modal
  appears on all three screens because they share the resolver.
- **Already allowed.** A service whose `payTo` is already on the card's list shows a disabled
  "Already allowed" button.
- **Names are per device.** The approved name and URL are kept in `localStorage`
  (`mooring:<owner>:merchants:<card>`) and shown above the shortened address. The chain only
  stores the address, so a name does not follow the owner to another browser.
- **Examples.** An empty resolver shows a seed row, "Examples, not recommendations." (currently
  "Rail402 demo", `https://demo.rail402.dev/weather`; outside a production build — `next dev`
  or the mock-wallet test build — also "Example merchant (local)", `http://localhost:3001/weather`).
  It only fills the URL field; the owner still looks up and confirms.
- **The `/allow` link.** When the agent is denied with `not_allowlisted`, the client prints a
  link to `/allow?card=<card>&url=<service url>`. The screen first proves the address runs the
  Mooring card code (its instance's WASM hash must equal `NEXT_PUBLIC_CARD_WASM_HASH`); any
  other contract gets "This link does not point to a Mooring card." with no resolver and no
  owner comparison, because a malicious contract could report the visitor as its owner and
  make its `add_merchant` do something else. It then requires the connected wallet to
  own the card, resolves the URL and shows "This request came from a link. Make sure it is a
  service your agent is meant to use." Link data is never trusted: the card and URL are only
  inputs, the terms come from a fresh resolve, and nothing is added without the owner's
  confirmation. On success it shows "Merchant allowed." with an "Open card" link.
- **Local development.** The resolver refuses `http:` and loopback sellers. Set the server-only
  variable `MOORING_RESOLVER_ALLOW_LOCAL=1` (the `dev` script and the Playwright config do) to
  resolve `examples/merchant-server` on `localhost`. Never set it on Vercel.
- **By address.** "Add by address instead" keeps the raw `G…` / `C…` path for a seller that
  cannot be resolved.

## Merchant directory (flow 3)

"Browse services" sits under the URL field of every resolver (wizard step 2 and the card
screen's "+ Add"; the `/allow` link flow keeps its single URL). It is fed by
`GET /api/directory?network=stellar:testnet|stellar:pubnet` (`lib/directory/`), which
aggregates public Stellar x402/MPP catalogues server-side:

| Source | Endpoint | Notes |
|---|---|---|
| Rail402 | `testnet.rail402.dev/discovery/resources` | testnet + pubnet sellers in one catalogue; `rail402.trust = domain_verified` → "verified by source", `settlements` shown |
| StellarSight | `stellarsight.xyz/discovery/resources?seeded=false` | small testnet catalogue; its rows use a non-USDC asset today, so they are fetched but not payable |
| MPP Router | `apiserver.mpprouter.dev/v1/services/catalog` | pubnet; rows paying the router's own address are flagged **proxy** (one allow covers the whole catalogue) |
| CDP x402 Bazaar | `api.cdp.coinbase.com/platform/v2/x402/discovery/resources` | ~40k resources, ~1.3k on `stellar:pubnet`; a full scan is ~40 × 3 MB, so it runs only with `MOORING_DIRECTORY_BAZAAR=1` |

Normalisation: one entry per Stellar `accepts[]` row, prices in USDC base units (MPP Router's
`$0.010/request` strings are converted), dedupe on `network|payTo|url` with source priority
Rail402 > StellarSight > Bazaar > MPP Router, and any payee fronting 25+ hosts is a proxy
regardless of source. **Payable** means the card's network *and* its USDC SAC; the other
network's payable rows are returned separately for the read-only "On Stellar mainnet · N
services" section (proxied rows are counted, not listed).

Caching: an in-memory snapshot per server instance (fresh 1 h, served stale up to 24 h while a
refresh runs) plus `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`, so the
CDN does the hourly cache; a failing source keeps the last good list and is reported in
`sources[]`. The browser memoises the response for ten minutes.

Two MPP-related additions. A first-party **`mooring`** source reads the hosted seller's `GET /`
document (`api.mooring.live`, `MOORING_SELLER_URL` to override) and yields one entry per resource,
so the directory always offers one x402 and one MPP service a card can pay; it outranks every
third-party catalogue in the dedupe. Every entry carries a `protocol` field (`x402` or `mpp`), and
an MPP row shows an **MPP** pill in the list. The resolver understands both protocols: it reads x402
terms first and, when the response carries none, the MPP Stellar charge challenges in
`WWW-Authenticate`; a service that offers neither is refused with "That URL did not answer with x402
or MPP payment terms". For an MPP service the confirmation modal adds the line "Pays through MPP
charge."

Picking a row does **not** add anything: it fills the URL field and runs the same live 402
lookup as a pasted URL, then the same preview and confirmation modal. If the live lookup fails,
the resolver offers the directory's payee through the add-by-address path instead. The seed
"Examples" buttons are shown only when no directory is available to a screen.

## Indexer (activity feed, discovery, merchant names)

Since Instaward #2 week 2 the app reads an indexer that lives in the same Next.js deployment
(`lib/indexer/`, `app/api/cards*`, `app/api/indexer/tick`) backed by Neon Postgres:

- **Discovery.** `useCards` asks `GET /api/cards?owner=` first — every card the factory created for
  the owner from any client (CLI included) plus manually tracked ones — and falls back to the salt
  probe when the indexer is unavailable. "Add existing card" also registers the card with
  `POST /api/cards/:card/track`.
- **Activity.** `ActivitySection` on the card screen pages `GET /api/cards/:card/activity`:
  payments (with the merchant's verified name), funding, withdrawals, freeze/unfreeze/cancel, merchant
  changes, policy/signer/label changes, with Stellar Expert links. Refusals never reach the chain;
  the ones agents report appear as "Refused" rows for the signed-in owner only (see [Alerts](#alerts)).
  **Export CSV** in the section head downloads the history; the file holds the newest 5 000 rows.
- **Merchant names.** After an add, the app posts the merchant's URL to
  `POST /api/cards/:card/merchants/:payTo/label`; the server re-resolves the 402 and stores the name
  only if the payee matches, so names are the same on every device and cannot be spoofed. The
  per-device `localStorage` copy stays as the offline fallback.

Without `DATABASE_URL` the routes answer 503 and the app behaves exactly as before. Everything else
(ingestion, backfill, schema, API) is in [`docs/indexer.md`](indexer.md).

## Alerts

The card screen has an Alerts panel below the agent section, hidden when the deployment has no
`MOORING_AUTH_SECRET`. Full guide: [`docs/alerts.md`](alerts.md).

- **Sign-in.** Alert settings are private, so the panel first asks you to sign in. The wallet signs
  a challenge transaction with sequence number `0`, which can never be submitted to the network; it
  costs nothing and moves nothing. The session lasts 24 hours.
- **Settings.** E-mail (confirmed by a mailed link), webhook URL (signed; the secret is shown once),
  "Payment above (USDC)" and "Balance below (USDC)" amounts, and the switches "Refused payments" and
  "80 % of period budget".
- **Test and log.** **Send test** delivers to every usable channel; the panel lists the last five
  deliveries with their status.
- **Activity feed.** Signed in as the owner, refused payments appear with their reason, merchant and
  amount. The CSV export includes them for the owner and only on-chain rows for anyone else.

## Known limitations and follow-ups

- **Merchants are added one transaction at a time.** The card constructor and the factory's
  `create_card` take no initial allowlist, so the wizard creates the card and then sends one
  `add_merchant` transaction — one Freighter prompt — per merchant. A v3 card constructor taking
  `Vec<Address>` (card code is immutable, so it needs a new factory) would make creation a single
  transaction. Scheduled before mainnet, with the audit.
- **Merchant names are per device** (`localStorage`) until the indexer lands; the chain keeps
  only the address.
- **The merchant directory is a mirror of public catalogues.** Rows are listed, not vetted;
  the CDP Bazaar scan is off by default (see "Merchant directory" above) until the indexer
  worker takes it over, so the mainnet section is Rail402's and MPP Router's view only.
- **Freighter only.** The wallet interface in `lib/wallet` is what a Stellar Wallets Kit adapter
  would implement; multi-wallet support is post-v1.
- **Refusals are only as complete as the reports.** A refused payment leaves no on-chain trace; it
  appears only when the agent reports it ([alerts.md](alerts.md#denial-reports)).
- **Cards created before the app** used a random salt and are not auto-discovered; import them
  with "Add existing card".
- Open polish items tracked for the fix wave after this PR: the transaction XDR details
  disclosure before signing (spec §7), `/cards` first-load bundle size (~304 kB, mostly the
  x402 client barrel import), and a dedicated `danger-text` contrast token so the axe
  colour-contrast rule can be re-enabled.
- The client still records **legacy (v1) auth credentials** for x402 payments because the
  deployed OpenZeppelin Channels facilitator requires them; that workaround goes away when the
  facilitator accepts CAP-71 `ADDRESS_V2` credentials (`docs/x402-integration.md`).
- **Testnet only, not audited.** Mainnet follows a security audit.
