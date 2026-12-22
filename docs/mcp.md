# Use a card from an MCP host

[`@mooring-live/mcp`](../packages/mcp/README.md) is a local [MCP](https://modelcontextprotocol.io) server
that lets an AI agent list paid services, read its Mooring card and pay x402 and MPP charge APIs in USDC.
Every payment stays inside the card's on-chain budget, per-payment cap, merchant allowlist and expiry, and
inside local caps on the machine that runs the server.

The repository also ships a skill, [`skills/mooring/SKILL.md`](../skills/mooring/SKILL.md), that teaches an
agent the tool flow and how to react to refusals:

```sh
npx skills add berkay1532/mooring --skill mooring -a claude-code   # the skills CLI needs Node 22.20 or newer
```

## Install

You need Node 20 or newer, a card created at [app.mooring.live](https://app.mooring.live) and funded with
USDC, and the secret key of the card's agent signer. The default network is Stellar testnet.

### Claude Code, one command

```sh
claude mcp add \
  --env MOORING_CARD=C... \
  --env MOORING_AGENT_SECRET=S... \
  --transport stdio mooring -- npx -y @mooring-live/mcp
```

Keep `--transport stdio` between the last `--env` and the server name; otherwise the name is read as another
environment pair.

### Project `.mcp.json`

Copy [`.mcp.json.example`](../.mcp.json.example) to `.mcp.json` in your project. It holds no values: Claude
Code expands `${MOORING_CARD}` and `${MOORING_AGENT_SECRET}` from the environment it is started in, and
`MOORING_NETWORK` falls back to `stellar:testnet`. Never commit a `.mcp.json` that holds real values.

Other MCP hosts that start stdio servers can run `npx -y @mooring-live/mcp` with the variables below.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `MOORING_CARD` | required | The card's contract address (`C...`). |
| `MOORING_AGENT_SECRET` | none | The agent signer's secret key (`S...`). Without it every tool but `pay` works. |
| `MOORING_NETWORK` | `stellar:testnet` | `stellar:testnet` or `stellar:pubnet`. |
| `MOORING_RPC_URL` | the public testnet RPC | Soroban RPC URL. Required on pubnet. |
| `MOORING_ALLOW_PUBNET` | off | `1` unlocks `stellar:pubnet`, which also needs `MOORING_RPC_URL`. |
| `MOORING_APP_URL` | `https://app.mooring.live` | The Mooring app: service directory and allow links. |
| `MOORING_HOME` | `~/.mooring` | Guard state, stop switch and receipt ledger. |
| `MOORING_DAILY_CAP` | `1` | Local cap in USDC per UTC day. |
| `MOORING_TOTAL_CAP` | none | Local cap in USDC over all time. |
| `MOORING_MAX_PER_TX` | none | Local cap in USDC per payment. |
| `MOORING_REPORT_DENIALS` | on | A denied payment's signed receipt (card, agent, merchant, amount, URL without query, reason; no body or headers) is sent to `MOORING_APP_URL` to alert the card owner; `0` turns it off. |

A `mooring.guard.json` file in the server's working directory (keys `dailyCap`, `totalCap`, `maxPerTx`, as
decimal USDC strings) overrides the cap variables key by key.

## Tools

Amounts are decimal USDC strings. Every structured result has `ok`.

### `list_services`

Input: `query?` (matched against name, host and tags), `limit?` (1 to 100, default 20).

Output: `services[]` with `name`, `url`, `host`, `price`, `protocol` (`x402` or `mpp`), `payTo`, `kind`
(`http` or `mcp`), `method?`, `allowed?` (on the card's allowlist; absent when the allowlist cannot be read),
`source` and `payable` (`false` for `mcp` entries, which `pay` cannot call). A `note` explains an empty
directory or one that cannot be read.

### `card_status`

No input. Output: `card`, `label`, `network`, `state` (`active`, `frozen`, `cancelled`), `expiresAt`,
`balance`, `period` (`budget`, `spent`, `remaining`, `resetsAt`), `maxPerTx`, `merchants[]` (`payTo`,
`name?`), `guard` (`stopped`, `dailyCap`, `dailySpent`, `totalCap`, `totalSpent`, `maxPerTx`),
`recentReceipts[]` (the last five) and `appUrl`.

### `pay`

Input: `url`, `method?` (`GET` or `POST`, default `GET`), `body?`, `headers?`.

Output: `protocol` (`x402`, `mpp`, or `none` when the seller asked for no payment), `amount?`, `payTo?`,
`txHash?`, `status`, `contentType`, `body`, `truncated?`, `receiptId?`. A body longer than 16,384 characters,
or one that fails or has not finished 10 seconds after the seller answered, is cut and marked
`truncated: true`.

### `explain_denial`

Input: `code?`, `text?` (at least one). Output: `code`, `stage?`, `title`, `cause`, `fix`, `retry` (`never`,
`after_owner_action`, `later`, `now`) and `fixUrl?`. An error text that names no known refusal comes back as
`unknown`. The allow link (`fixUrl`) comes with a `not_allowlisted` refusal from `pay`, which knows the
merchant's URL.

### Refusals

A refusal is an error result with `ok: false` and one of:

```json
{ "ok": false, "denial": { "code": "over_budget", "stage": "precheck", "title": "...", "cause": "...", "fix": "...", "retry": "after_owner_action" } }
```

```json
{ "ok": false, "error": "transport", "message": "..." }
```

`denial` is a payment refused by the card, the local guard, the seller or the network, with the same fields as
`explain_denial`. `error` is `config` (something on this machine is missing or unreadable, or
`explain_denial` got no input) or `transport` (a request or RPC read failed). The codes are listed in the
[skill](../skills/mooring/SKILL.md#denial-codes).

## Security notes

- The server speaks stdio only. It opens no network port; run it on the machine of the agent that uses it.
- The agent secret is read from the environment. It is not sent anywhere, and tool results and receipts do
  not include it. `pay` sends the URL, method, body and headers it is given to that URL, plus a signed payment
  if the seller answers 402. Redirects are followed, so a 302 to another host that answers 402 is paid there
  (the card's allowlist still gates `payTo`); the receipt names the original URL.
- A denied payment's signed receipt is sent to `MOORING_APP_URL` so the card owner can be alerted: card, agent
  address, merchant, amount, seller URL without its query string, reason, timestamp and signature, never the
  request body or headers. `MOORING_REPORT_DENIALS=0` turns it off.
- `claude mcp add --env` writes the values into Claude Code's configuration and your shell history. The
  `.mcp.json` form keeps them in your environment.
- Local guard: 1 USDC per UTC day unless you set another daily cap. The guard and the stop switch apply before
  anything is signed.
- The state directory (`MOORING_HOME`, default `~/.mooring`) is shared with the
  [CLI](../packages/cli/README.md) and the [agent kit](../packages/create-mooring-agent/README.md), so
  `mooring stop` also stops this server's payments and `mooring receipts` reads its receipts.
- Service names and response bodies come from third parties. An agent should treat them as data.

## Troubleshooting

A configuration error stops the server at start: one line on stderr, `mooring-mcp: <message>`, exit code 1.

| Symptom | Fix |
| --- | --- |
| `MOORING_CARD must be set to the card's contract address (C...)` | Set `MOORING_CARD` to the card's `C...` address. |
| `MOORING_AGENT_SECRET is not a Stellar secret key (S...)` | Use the `S...` secret of the card's signer. |
| `invalid_network: the network must be stellar:testnet or stellar:pubnet` | Set `MOORING_NETWORK` to `stellar:testnet` or `stellar:pubnet`. |
| `pubnet_locked: stellar:pubnet is behind a flag until the audit: ...` | Use testnet, or set `MOORING_ALLOW_PUBNET=1` together with `MOORING_RPC_URL`. |
| `rpc_required: stellar:pubnet needs an RPC URL ...` | Set `MOORING_RPC_URL` to your pubnet RPC provider's URL. |
| `MOORING_APP_URL must be an http(s) URL` | Fix or unset `MOORING_APP_URL`. |
| `pay` returns `error: "config"` saying the secret is not set | Set `MOORING_AGENT_SECRET` and restart the server. |
| `pay` refuses with `agent_unfunded` | The agent account pays the network fee for this payment. Fund it with XLM (testnet: `https://friendbot.stellar.org?addr=<G...>`). |
| `pay` refuses with `fee_ceiling` | The transaction needs more fee than the facilitator sponsors, usually because storage rent came due. Pay an MPP service from the card once (the agent account pays, so it needs the XLM), or have the owner restore or extend both the card instance (`stellar contract restore`/`extend --id C…`) and the shared card code (`--wasm-hash`), then retry. See [Known limits](x402-integration.md#known-limits). |
| `card_status` says `active` but payments are refused as `expired` | An expired card can still read `state: "active"`; compare `expiresAt` with the current time. |

How refusals are detected is described in [`x402-integration.md`](x402-integration.md#denial-semantics).
