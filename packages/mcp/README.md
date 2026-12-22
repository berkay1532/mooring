# @mooring-live/mcp

An [MCP](https://modelcontextprotocol.io) server for [Mooring](https://mooring.live) spending cards on Stellar.
It lets an AI agent list paid services, read its card and pay x402 and MPP APIs per request in USDC, within the
card's on-chain budget, merchant allowlist and expiry.

Requires Node 20 or newer, a card (create one at [app.mooring.live](https://app.mooring.live)) and the secret key
of the card's agent signer. The default network is Stellar testnet.

## Setup

### Claude Code

```sh
claude mcp add \
  --env MOORING_CARD=C... \
  --env MOORING_AGENT_SECRET=S... \
  --transport stdio mooring -- npx -y @mooring-live/mcp
```

Keep `--transport stdio` between the last `--env` and the server name.

### `.mcp.json`

For a project-wide configuration that can be committed, reference variables from your environment instead of
writing the values into the file:

```json
{
  "mcpServers": {
    "mooring": {
      "command": "npx",
      "args": ["-y", "@mooring-live/mcp"],
      "env": {
        "MOORING_CARD": "${MOORING_CARD}",
        "MOORING_AGENT_SECRET": "${MOORING_AGENT_SECRET}"
      }
    }
  }
}
```

Any other MCP host that starts stdio servers works the same way: run `npx -y @mooring-live/mcp` with these
variables.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `MOORING_CARD` | required | The card's contract address (`C...`). |
| `MOORING_AGENT_SECRET` | none | The agent signer's secret key (`S...`). Without it every tool but `pay` works. |
| `MOORING_NETWORK` | `stellar:testnet` | `stellar:testnet` or `stellar:pubnet`. |
| `MOORING_RPC_URL` | the public testnet RPC | Soroban RPC URL. Required on pubnet. |
| `MOORING_ALLOW_PUBNET` | off | `1` unlocks `stellar:pubnet`, which also needs `MOORING_RPC_URL`. |
| `MOORING_APP_URL` | `https://app.mooring.live` | The Mooring app: service directory and "allow this merchant" links. |
| `MOORING_HOME` | `~/.mooring` | Local guard state, stop switch and receipt ledger. |
| `MOORING_DAILY_CAP` | `1` | Local cap in USDC per UTC day. |
| `MOORING_TOTAL_CAP` | none | Local cap in USDC over all time. |
| `MOORING_MAX_PER_TX` | none | Local cap in USDC per payment. |
| `MOORING_REPORT_DENIALS` | on | Sends a denied payment's signed receipt to the app so the card owner can be alerted; `0` turns it off. |

A `mooring.guard.json` file in the server's working directory (keys `dailyCap`, `totalCap`, `maxPerTx`, decimal
USDC strings) overrides the cap variables key by key.

A configuration error is printed to stderr as one line and the server exits with code 1.

## Tools

| Tool | Input | Output |
| --- | --- | --- |
| `list_services` | `query?` (name, host or tag), `limit?` (1–100, default 20) | `services`: name, URL, price, protocol, merchant, kind, `payable`, `allowed` (on the card's allowlist; absent if it cannot be read). `note` when the list is empty because the directory has nothing or cannot be read. |
| `card_status` | none | State, `expiresAt`, balance, this period's budget, spent, remaining and reset time, per-payment cap, merchants, local caps and spending, the last five receipts. |
| `pay` | `url`, `method?` (`GET` or `POST`, default `GET`), `body?`, `headers?` | `protocol` (`x402`, `mpp`, or `none` when the seller asked for no payment), `amount`, `payTo`, `txHash`, `status`, `contentType`, `body`, `truncated`, `receiptId`. |
| `explain_denial` | `code?`, `text?` (at least one) | `code`, `title`, `cause`, `fix`, `retry`, and `fixUrl` where an owner action has a link. |

Amounts are decimal USDC strings. Every structured result has `ok`. A refusal is an error result with
`ok: false` and either `denial` (the same shape as `explain_denial`) or `error` (`config` or `transport`) with a
`message`. Response bodies longer than 16,384 characters are cut and marked `truncated: true`, as is a body that fails
or has not finished 10 seconds after the seller answered; the payment fields are returned either way.

An expired card can still report `state: "active"`: compare `expiresAt` with the current time.

## What `pay` sends and never sends

`pay` sends the URL, method, body and headers it is given to that URL. If the seller answers 402, it sends the
same request again with a payment signed by the agent key (an x402 payment header or an MPP credential), which
authorizes one USDC transfer from the card to the seller. It uses the Soroban RPC to read the card and to prepare
that transfer.

It never sends the agent secret key: signing happens on your machine, and the secret does not appear in tool
results or receipts. A signed receipt of each payment attempt is appended to `receipts.jsonl` in `MOORING_HOME`.
Only the receipts of denied payments are uploaded, to `MOORING_APP_URL`, as described below.

## What a denial report contains

When a payment is denied (by the card's policy or by a local guard cap or stop switch), its signed
receipt is sent to the Mooring app so the card owner can be alerted. The report is that receipt:

- the card and the agent's address (public key), with the agent key's signature over the receipt
- the merchant (`payTo`), the asset, the amount in USDC base units, the network and the protocol
- the seller URL without its query string or fragment, when the request had an http(s) URL
- the reason and the timestamp, with the receipt's id, version and `denied` status

It never contains the request body or headers, or any secret key. Settled and failed payments are
not reported. Turn it off with `MOORING_REPORT_DENIALS=0`.

## Limits

Two layers apply to every payment. The card enforces its budget, per-payment cap, allowlist, expiry and
frozen or cancelled state on-chain. Before anything is signed, this server also applies local caps, **1 USDC per
UTC day by default**, and the local stop switch. Both use the state in `MOORING_HOME`, which the
[`@mooring-live/cli`](https://www.npmjs.com/package/@mooring-live/cli) shares, so `mooring stop` also stops this
server's payments.

## License

Apache-2.0
