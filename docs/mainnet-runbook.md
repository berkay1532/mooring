# Mainnet runbook (draft)

> **This is a draft. It has not been executed.** No Mooring contract is deployed on
> `stellar:pubnet`. A Soroban security audit precedes any mainnet step, and a mainnet deployment is
> outside the current scope. Only the read-only preflight has been run against mainnet (see the
> [appendix](#appendix-preflight-reports)).

Placeholders: `C…`/`G…` are addresses, `$RPC` is the mainnet RPC URL. Secrets are read from
environment variables or `stellar keys` identities; never put one in a file in the repository or in
a command's arguments.

```sh
export RPC=https://your-pubnet-rpc.example
stellar network add mainnet --rpc-url "$RPC" \
  --network-passphrase "Public Global Stellar Network ; September 2015"
```

## 1. Prerequisites

| Item | How it is checked |
|---|---|
| Audit report published | the auditor's report; every finding has a disposition |
| Fixes merged, CI green | `gh pr list --state open`; `gh run list --branch main --limit 1` |
| Tagged release of the audited commit | `git tag -a vX.Y.Z <commit> && git push origin vX.Y.Z`; `gh release create vX.Y.Z` |
| Contracts built from that tag | `git checkout vX.Y.Z && make test` |
| WASM hashes recorded and matched to the audit | `shasum -a 256 target/wasm32v1-none/release/mooring_card.wasm target/wasm32v1-none/release/mooring_factory.wasm` |

Code work that must be merged before the deploy (it does not exist yet):

- **Indexer backfill** uses stellar.expert `testnet` and `horizon-testnet.stellar.org` by default,
  and neither `apps/web/scripts/indexer-backfill.ts` nor `apps/web/lib/indexer/defaults.ts`
  overrides them. Both need `expertNetwork: "public"` and `horizonBase: "https://horizon.stellar.org"`
  for a pubnet build.
- **App domain.** `mooring pay` sends denial reports to `https://app.mooring.live` and has no option
  to change it, and `Allow it:` links default to the same host. Decide whether the pubnet app takes
  that domain (testnet moves) or the CLI and agent kit gain an app URL setting first.

## 2. Accounts and custody

| Account | Holds | Custody |
|---|---|---|
| Deployer | XLM for the upload and the factory deploy | offline or hardware-backed; used only for deploys |
| Factory admin | none: the factory has no admin and no upgrade path | nothing to hold |
| Card owner | XLM for owner calls, USDC for funding | the user's wallet (Freighter); Mooring never holds it |
| Agent key | signs card payments; for MPP also pays the network fee, so needs XLM | on the agent's host, in its secret store; rotated with `set_signer` |
| Seller `payTo` | receives USDC; a `G…` account needs a USDC trustline | the operator |

Create the deployer with `stellar keys generate mooring-mainnet-deployer --secure-store` (or add a
hardware key), then fund it from an exchange or an existing wallet. There is no friendbot.

## 3. Deploy order

Do not skip ahead: each step uses the output of the one before.

1. **Card WASM upload.**
   ```sh
   stellar contract upload --source-account mooring-mainnet-deployer --network mainnet \
     --wasm target/wasm32v1-none/release/mooring_card.wasm
   ```
   The printed hash must equal the recorded `shasum` of the card WASM.
2. **Factory deploy.**
   ```sh
   stellar contract deploy --source-account mooring-mainnet-deployer --network mainnet \
     --wasm target/wasm32v1-none/release/mooring_factory.wasm \
     -- --card_wasm_hash <card wasm hash>
   ```
   Record the factory address, the transaction hash and its ledger.
3. **Client constant.** Add `KNOWN_DEPLOYMENTS["stellar:pubnet"]` (`factory`, `usdc`,
   `cardWasmHash`) in `packages/x402-client/src/deployments.ts`, and update every copy of "there is
   no pubnet factory":
   - `packages/x402-client/src/network.ts`: `MESSAGES.pubnet_locked`;
   - `packages/create-mooring-agent/src/index.ts`: `PUBNET_LOCKED`, the kit's copy of that message
     (a test compares the two);
   - `packages/cli/src/preflight.ts`: `PUBNET_NO_CARD_NOTE`;
   - `apps/web/components/wizard/ConfirmStep.tsx`: the note under the disabled create button, and
     `apps/web/components/layout/NetworkBanner.tsx`: `NO_FACTORY_NOTICE`. Both show only while
     `NEXT_PUBLIC_FACTORY_ADDRESS` is empty, so they disappear with step 6; check the wording;
   - the README files of the client, the CLI, the kit and its `template/`, and
     `docs/x402-integration.md`.

   `grep -rniE "factory (is )?not deployed|no mooring factory" packages apps docs` finds them. PR, CI, merge.
4. **Publish packages** under new versions (bump them in the same PR), the client first, each with
   the owner's npm OTP:
   ```sh
   npm run build
   npm publish -w packages/x402-client --access public
   npm publish -w packages/cli --access public
   npm publish -w packages/create-mooring-agent --access public
   npm publish -w packages/mcp --access public
   ```
5. **Database.** Create a **new** Neon database for pubnet (Vercel → Storage → Create Database →
   Neon). The schema has no network column, so it cannot be shared with testnet. Apply the schema
   with `npm run db:migrate -w apps/web` with its `DATABASE_URL` in `apps/web/.env.local`.
6. **App environment** (Vercel → the pubnet web project → Settings → Environment Variables →
   Production), then Deployments → Redeploy. `NEXT_PUBLIC_*` values are read at build time.

   | Variable | Value |
   |---|---|
   | `NEXT_PUBLIC_STELLAR_NETWORK` | `stellar:pubnet` |
   | `NEXT_PUBLIC_ALLOW_PUBNET` | `1` (without it the build runs entirely on testnet and says so) |
   | `NEXT_PUBLIC_RPC_URL` | the mainnet RPC (visible in the browser, see [RPC](#4-rpc-provider)) |
   | `NEXT_PUBLIC_NETWORK_PASSPHRASE` | `Public Global Stellar Network ; September 2015` |
   | `NEXT_PUBLIC_FACTORY_ADDRESS` | the factory from step 2 |
   | `NEXT_PUBLIC_USDC_SAC` | `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` |
   | `NEXT_PUBLIC_CARD_WASM_HASH` | the hash from step 1 |
   | `NEXT_PUBLIC_APP_URL` | the pubnet app's origin |
   | `DATABASE_URL` | the database from step 5 |
   | `CRON_SECRET`, `MOORING_AUTH_SECRET` | new values, not the testnet ones (`openssl rand -hex 32`) |
   | `RESEND_API_KEY`, `ALERT_FROM_EMAIL` | see [alerts.md](alerts.md#operator-setup) |

   Never set `MOORING_RESOLVER_ALLOW_LOCAL` on Vercel. With an empty factory address the app
   disables card creation and the indexer answers `503 no_factory`. The alert and denial-report
   routes do not depend on the factory address: they verify the card's WASM hash or signer on chain.
7. **DNS** (only for a new host): Vercel → Project → Settings → Domains → add it, then create the
   `CNAME` it names at the DNS provider.
8. **Indexer backfill** from the factory's first ledger ([indexer.md](indexer.md#backfill-one-time-history-import)),
   after the code change in section 1:
   ```sh
   cd apps/web && npm run indexer:backfill
   ```
   with `.env.local` holding the pubnet `DATABASE_URL` and `NEXT_PUBLIC_*` values. It reads the
   factory's history from its first event.
9. **Seller** (if Mooring hosts one on mainnet): a separate Vercel project with the variables in
   [seller.md](seller.md#configuration), then Settings → Domains and a `CNAME` as above.

## 4. RPC provider

Pubnet has no default RPC. Choose from
<https://developers.stellar.org/docs/data/apis/rpc/providers>; `https://mainnet.sorobanrpc.com`
answered healthy on 2026-12-22 (protocol 30). Before choosing, confirm:

- `getHealth`, `simulateTransaction`, `sendTransaction`, `getTransaction` and `getEvents` are served,
  and the event retention covers the indexer's tick interval with margin;
- rate limits cover the app, the 5-minute tick and agents;
- how it is authenticated. `NEXT_PUBLIC_RPC_URL` ships to the browser: a key in that URL is public,
  so use an unauthenticated or origin-restricted endpoint there.

Enforcing simulations send signed authorization entries to the provider, so use one you trust.

## 5. Facilitator and OZ key

- Facilitator: `https://channels.openzeppelin.com/x402` (OpenZeppelin Channels).
- It requires an API key (`401` without one). Get a **mainnet** key from OpenZeppelin Channels; the
  testnet key is separate. Store it as `OZ_API_KEY` in the seller's Vercel project only.
- Check the key: `OZ_API_KEY=… mooring preflight --network stellar:pubnet --allow-pubnet --rpc "$RPC"`
  (export the key from a secret store). The Facilitator section must answer HTTP 200 and list an
  `exact` kind.
- Ask OpenZeppelin for the mainnet fee ceiling. It is not published.

## 6. USDC

| | |
|---|---|
| SAC (pubnet) | `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` |
| Classic asset | `USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN` |
| Decimals | 7 |

Verify with the preflight's Asset section. A card holds USDC at its own contract address; a `G…`
merchant needs a trustline.

## 7. Fee budget

From preflight and testnet measurements. Mainnet resource and rent fees have **not** been measured.

| Figure | Value |
|---|---|
| Inclusion fee p50, pubnet (2026-12-22) | 200 stroops |
| Card-paid transfer resource fee, testnet, 1 merchant | 33 926 stroops |
| Card-paid transfer resource fee, testnet, 32 merchants | 49 380 stroops |
| Enforcing preflight, testnet (2026-12-22) | 17 229 stroops |
| `@x402/stellar` facilitator default ceiling | 50 000 stroops |

Only an enforcing figure (signed with the agent key) is comparable with these. The preflight's
unsigned flow section is not a fee estimate.

Who pays: x402, the facilitator; MPP charge, the agent account; owner calls, the owner.

### The fee ceiling and card TTL

The facilitator refuses a payment whose simulation-derived fee exceeds its ceiling, with
`invalid_exact_stellar_payload_fee_exceeds_maximum`. Nothing is submitted.

A payment depends on two ledger entries with a TTL each: the card's **instance**, and the card
**code**, one entry shared by every card. A call from a card extends each of them only when that
entry itself has less than 17 280 ledgers (≈1 day) left, and then to 518 400 ledgers (≈30 days).
Constants: `INSTANCE_TTL_THRESHOLD` and `INSTANCE_TTL_EXTEND_TO` in `contracts/card/src/lib.rs`.
An entry whose TTL ran out is archived, and the next call that uses it restores it. The rent for
either is charged to the transaction that causes it:

- The first call from **any** card after the shared code entry crosses the threshold (or is
  archived) pays for the code, which is most of the rent; the other cards then pay nothing for it.
- Each card's first call after its own instance crosses the threshold pays for that instance.
- Extensions come about every 30 days, and they are not an effect of idle cards only: an earlier
  call extends nothing, so busy cards cross the threshold too.
- A new or restored entry starts with the network's minimum TTL, not 30 days: 120 960 ledgers (≈7
  days) on testnet on 2026-12-22. Not called in its last day, it is archived, whatever happened before.

An x402 payment cannot carry this rent, because the facilitator sponsors the fee and refuses it. An
agent-paid MPP payment can. The owner can also extend both entries with `stellar contract extend`
before they run out ([Monitoring](#9-monitoring)). A third entry matters for a funded card: its USDC
balance inside the token contract (persistent, key `["Balance", <card address>]`). The SAC extends it
on every transfer, so an active card keeps it alive, but an idle card's balance entry can be archived
too; it is extended with `--id <USDC SAC> --key-xdr <key> --durability persistent`.

Measured on testnet on 2026-12-25 (`testnet.md`, "Measured: a 90-day owner-side extension"): a
90-day extension cost ≈32 XLM for the shared code entry, ≈0.1 XLM for one card instance and
≈0.02 XLM for one balance entry, almost all of it rent. The code entry is paid once for all cards.

Observed on testnet on 2026-12-22, on a card idle since 2026-11-28: the x402 payment was refused.
One agent-paid MPP payment
(tx `03696f9df6ce41de54e75e82c83befcd3aa1511d43b2d0172c59d207f7b77be7`) restored the instance and
the shared code entry, both archived by then, and was charged 244 457 280 stroops of rent (≈24.45
XLM). The enforcing simulation then measured 17 229 stroops and the x402 payment settled
(tx `e2f9d08a690c187365686a9ed4db5ec36920ebf995d38bac288fff5bb45f2188`). The amount varies with the
size of the entries, the ledgers paid for and the ledger's prices. The extension to 30 days covers
more ledgers than that restore did, so expect it to cost more; it has not been measured. Budget XLM
on the account that will pay, and measure the mainnet amounts.

## 8. Verification

Use one real card with a small balance, owned by the operator.

1. **Create and set up the card.**
   ```sh
   OWNER_SECRET=… mooring create --network stellar:pubnet --allow-pubnet --rpc "$RPC" \
     --label canary --signer G… --budget 0.01 --period 1d
   ```
   (export `OWNER_SECRET` from a secret store). Fund it and allowlist the seller in the app, or:
   ```sh
   stellar contract invoke --network mainnet --source-account <owner> \
     --id CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75 \
     -- transfer --from G… --to C… --amount 100000      # 0.01 USDC
   stellar contract invoke --network mainnet --source-account <owner> --id C… \
     -- add_merchant --merchant G…
   ```
2. **Preflight with the card** (`AGENT_SECRET` in the environment):
   ```sh
   mooring preflight --network stellar:pubnet --allow-pubnet --rpc "$RPC" \
     --card C… --merchant G… --amount 0.001
   ```
   Expect `Flow (enforcing)`, `Local policy check: allowed`, a resource fee under 50 000 and
   `Result: ok`.
3. **First payment**, 0.001 USDC:
   ```sh
   mooring pay https://<pubnet seller>/quote --card C… --max-per-tx 0.001 \
     --network stellar:pubnet --allow-pubnet --rpc "$RPC"
   ```
   Open the printed settlement hash on <https://stellar.expert/explorer/public>. The card balance
   drops by 0.001.
4. **A refusal.** Remove the merchant (app, or `remove_merchant` as above) and repeat step 3 with
   `--no-precheck`. Expect `[not_allowlisted at simulate]`, exit code 2 and no transaction: the
   card itself refused. Add the merchant back.
5. **App and indexer.** The card and the payment show in the app's Activity feed; the refusal shows
   to the signed-in owner; the configured alert arrives.

Record every hash in `docs/`.

## 9. Monitoring

| What | How |
|---|---|
| Indexer | `curl -H "Authorization: Bearer $CRON_SECRET" https://<app>/api/indexer/tick`: `caughtUp: true`, no `gap` |
| 5-minute tick | GitHub → Actions → `indexer-tick`. It calls one deployment (`MOORING_APP_URL`); add a second step or workflow, with its own secret, for pubnet |
| Daily safety net | Vercel → Project → Settings → Cron Jobs (`/api/indexer/tick`, 03:00 UTC) |
| Alerts | the card's "Send test" and delivery log ([alerts.md](alerts.md)) |
| App errors | Vercel → Project → Logs |
| Seller | `curl -i https://<seller>/health` |
| TTL of the shared card code entry | `liveUntilLedgerSeq` against `latestLedger`, from the first command below |
| TTL of each card's instance | the same, from the second command |
| Fee of the next payment | `mooring preflight --card C… --merchant G… --amount …` with the agent key: a resource fee above the ceiling means the next x402 payment will be refused |

**Keep cards alive.** Watch both TTLs, the code entry's as well as each card's instance:

```sh
stellar ledger entry fetch contract-code --network mainnet --wasm-hash <card wasm hash>
stellar ledger entry fetch contract-data --network mainnet --contract C… --instance
```

Extend them ahead of time with the network's extend operation (CLI syntax checked, not exercised on a
card). The code needs it once for all cards, the instance once per card:

```sh
stellar contract extend --network mainnet --source-account <payer> --id C… --ledgers-to-extend 518400
stellar contract extend --network mainnet --source-account <payer> --wasm-hash <card wasm hash> --ledgers-to-extend 518400
```

In an entry's last day of TTL, a call that the facilitator ceiling does not apply to extends it as
well: an agent-paid MPP payment, an owner call, or `bump()`, which anyone may call:

```sh
stellar contract invoke --network mainnet --source-account <payer> --id C… --send=yes -- bump
```

`--send=yes` is needed because the CLI otherwise only simulates a call that writes no data.
`bump()` and owner calls made earlier than that do not extend.

An archived entry is restored by the next agent-paid payment or owner call, which pays for it, or by
`stellar contract restore`. The factory's instance and code have TTLs too; extend them the same way
if no card is created for weeks. A keep-alive job, or a different extension policy, is a v2 item after
the audit.

## 10. Rollback

Contracts cannot be undeployed, and turning the app's flag off does not stop cards from paying.

| Step | Action |
|---|---|
| Stop one card's payments | owner: `freeze` (app, or `stellar contract invoke … -- freeze`); `mooring stop` on the agent host |
| Recover funds | owner: `withdraw` or `cancel` (cancel sweeps the balance to the owner) |
| App back to the previous version (preferred) | Vercel → Deployments → Instant Rollback, or take the app offline (remove its domain, or pause the project) |
| App flag off (only if a rollback is not possible) | Vercel → Settings → Environment Variables: remove `NEXT_PUBLIC_ALLOW_PUBNET`, **and** set `MOORING_INDEXER_DISABLED=1` (or remove `DATABASE_URL`) so testnet events are not written to the pubnet database, **and** set `NEXT_PUBLIC_CARD_WASM_HASH` back to the testnet hash in `.env.example`; then Deployments → Redeploy. The build runs on testnet and says so |
| Indexer off | set `MOORING_INDEXER_DISABLED=1`, redeploy |
| Seller off | Vercel → remove the domain, or pause the project |
| DNS | point the `CNAME` back to the previous target, or delete it |
| Packages | `npm deprecate @mooring-live/x402-client@X.Y.Z "reason"`; `npm dist-tag add @mooring-live/x402-client@<previous> latest`; same for `cli`, `mcp`, `create-mooring-agent` |

The app guards the flag-off path too: a build that fell back to testnet uses the whole testnet set,
card WASM hash included, and treats the indexer, alerts and denial reports as disabled (`503
no_database`, no tick). Set the variables anyway: a deployment built before this guard does neither.

## 11. Go / no-go

- [ ] Audit complete; findings fixed or accepted in writing
- [ ] Release tagged, CI green, WASM hashes match the audited build
- [ ] The two code items in section 1 merged
- [ ] Deployer custody agreed and funded
- [ ] RPC provider chosen and checked
- [ ] Mainnet OZ key works; fee ceiling known
- [ ] Mainnet card-paid and TTL-extension fees measured, XLM budgeted
- [ ] Keep-alive owner named
- [ ] Preflight with a real card: `Result: ok`
- [ ] First 0.001 USDC payment settled; `not_allowlisted` refusal observed
- [ ] Indexer, tick, alerts and logs watched
- [ ] Rollback rehearsed (flag off, freeze, withdraw)
- [ ] Terms, support contact and incident contact published

## Appendix: preflight reports

Captured on 2026-12-22 from the real networks. Simulation and reads only. The testnet runs used
`AGENT_SECRET` in the environment. Newer builds print a refusal's cause and next step on lines of
their own.

**Testnet, enforcing: an allowed payment of 0.001 USDC.**

```sh
mooring preflight --card C… --merchant G… --amount 0.001
```

````markdown
# Mooring preflight — stellar:testnet

Simulation only: nothing was submitted.

## Chain

- Latest ledger: 6375704 (protocol 30)
- Soroban inclusion fee: p50 100, p90 100, max 200 stroops

## Asset

- USDC contract: CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
- Name: USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5, symbol: USDC, decimals: 7

## Facilitator

- URL: https://channels.openzeppelin.com/x402/testnet
- Reachable: HTTP 401 in 60 ms
- Note: API key required

## Flow (enforcing)

- Local policy check: allowed
- Auth entry signers: CBI3L3KLF63F2I72ZGHVC766JZCDPBCTLQVLP7X36G5MB3DVD62CV7RY
- Resource fee: 17229 stroops
- Fee estimate (inclusion p50 + resource fee): 17329 stroops (0.0017329 XLM)

Result: ok
````

**Testnet, enforcing: 0.3 USDC on a card capped at 0.25 per payment; the card refuses.**

```sh
mooring preflight --card C… --merchant G… --amount 0.3
```

````markdown
# Mooring preflight — stellar:testnet

Simulation only: nothing was submitted.

## Chain

- Latest ledger: 6375705 (protocol 30)
- Soroban inclusion fee: p50 100, p90 100, max 200 stroops

## Asset

- USDC contract: CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
- Name: USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5, symbol: USDC, decimals: 7

## Facilitator

- URL: https://channels.openzeppelin.com/x402/testnet
- Reachable: HTTP 401 in 88 ms
- Note: API key required

## Flow (enforcing)

- Local policy check: over_per_tx_cap
- Auth entry signers: CBI3L3KLF63F2I72ZGHVC766JZCDPBCTLQVLP7X36G5MB3DVD62CV7RY
- Refused: The payment is over the card's per-transaction cap [over_per_tx_cap]. Next: Ask the card owner to raise the per-transaction cap, or pay a cheaper offer.
- Note: the card refused the payment, so no fee was measured

Result: ok
````

**Pubnet, no card: chain, asset and facilitator.**

```sh
mooring preflight --network stellar:pubnet --allow-pubnet --rpc https://mainnet.sorobanrpc.com
```

````markdown
# Mooring preflight — stellar:pubnet

Simulation only: nothing was submitted.

## Chain

- Latest ledger: 66122158 (protocol 30)
- Soroban inclusion fee: p50 200, p90 200, max 202 stroops

## Asset

- USDC contract: CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75
- Name: USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN, symbol: USDC, decimals: 7

## Facilitator

- URL: https://channels.openzeppelin.com/x402
- Reachable: HTTP 401 in 85 ms
- Note: API key required

## Flow (skipped)

- Note: no Mooring card on pubnet (factory not deployed); flow check skipped. For comparison, card-paid transfers measured on testnet cost 33 926 stroops (1 merchant) and 49 380 stroops (full 32-merchant allowlist).

Result: ok
````
