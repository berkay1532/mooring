# Loom script — Mooring, second month (3 minutes)

> Recorded 2026-12-25: <https://youtu.be/m0G4jo2sEiQ> (3 min 37 s; the run and its hashes are in
> [`testnet.md`](testnet.md), "Walkthrough video").

Record at 1080p with the browser on the left half and a terminal on the right. Testnet throughout. The
card is a fresh one created in the app during the recording.

## Before recording

- [ ] The packages are on npm (`npx -y @mooring-live/mcp` resolves).
- [ ] `https://api.mooring.live/health` answers 200 ([`seller.md`](seller.md), "Verify").
- [ ] Alerts are enabled on app.mooring.live, including e-mail ([`alerts.md`](alerts.md)).
- [ ] An agent key made with `mooring keygen`; its secret exported as `MOORING_AGENT_SECRET` off camera,
      and the account funded by friendbot. Only the public key is pasted into the wizard.
- [ ] The install command from [`mcp.md`](mcp.md) ("Claude Code, one command") ready to paste, so the
      secret is never on screen:

      ```sh
      claude mcp add \
        --env MOORING_CARD=C... \
        --env MOORING_AGENT_SECRET="$MOORING_AGENT_SECRET" \
        --transport stdio mooring -- npx -y @mooring-live/mcp
      ```

- [ ] After creating the card, cut: under **Alerts**, sign in, enter the e-mail address, save and
      confirm it. A new card has no alert settings.
- [ ] One dry run, including the refused payment and the e-mail.

## Script

| Time | Screen | Say |
|---|---|---|
| 0:00 | app.mooring.live | "Mooring gives an AI agent a spending card on Stellar: a Soroban account that holds USDC and enforces a budget, a merchant allowlist and an expiry on every payment. It is non-custodial: the owner keeps control." |
| 0:30 | Wizard: create card (label, 1 USDC per day, max 0.25 per transaction), paste the agent public key, show Browse services, add the hosted seller by its URL, fund with 1 USDC | "The owner creates a card from a wallet, picks merchants from the directory or by URL, and funds it. The policy lives on-chain; the agent only gets a signer key." |
| 1:00 | Terminal: `claude mcp add` as above, then in Claude Code: "What is my card's status?" → `card_status` output | "An MCP host can mount the card. Claude Code sees four tools: list services, card status, pay, and explain a denial." |
| 1:30 | Claude Code: "Pay for a quote from api.mooring.live" → `pay` result with the transaction hash; browser: the payment row in the activity feed | "A payment is a USDC transfer from the card to the merchant, settled through the x402 facilitator. The card's `__check_auth` decides." |
| 2:15 | Claude Code: ask to pay a merchant that is not on the list → refusal; `explain_denial` output; browser: the "Refused" row; inbox: the alert e-mail | "Over-limit or unauthorised payments are refused. The agent reports the signed refusal, and the owner gets an e-mail." |
| 2:45 | Browser: Alerts panel (payment threshold, low balance, 80 % of period budget), Export CSV | "Owners set thresholds and webhooks, and export the card's history as CSV. All of this runs on testnet today; mainnet follows the audit." |

End on the card screen. Total ≈ 3:00.
