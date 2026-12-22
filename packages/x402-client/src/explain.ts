import { cardDenialFromText } from "./denial-from-sim.js";
import {
  CARD_ERRORS,
  CardPolicyDenied,
  DEFAULT_APP_URL,
  GuardDenied,
  PaymentError,
  allowMerchantUrl,
  type DeniedMerchant,
  type DenialReason,
  type DenialStage,
  type GuardReason,
} from "./denial.js";

export type ExplanationCode =
  | DenialReason
  | GuardReason
  | "seller_refused"
  | "agent_unfunded"
  | "sequence_conflict"
  | "fee_ceiling"
  | "unconfirmed"
  | "not_payable"
  | "pubnet_locked"
  | "rpc_required"
  | "invalid_network"
  | "unknown";

/** Why a payment did not happen, and what to do about it. */
export type Explanation = {
  code: ExplanationCode;
  stage?: DenialStage | "guard" | "seller" | "network" | "config";
  title: string;
  cause: string;
  fix: string;
  /** The web app's allow page; only for `not_allowlisted` with a known card and merchant URL. */
  fixUrl?: string;
  /** Whether the same payment can be tried again, and when. */
  retry: "never" | "after_owner_action" | "later" | "now";
};

type Entry = Omit<Explanation, "code" | "fixUrl">;

const TABLE: Record<ExplanationCode, Entry> = {
  frozen: {
    title: "The card is frozen",
    cause: CARD_ERRORS[3]!,
    fix: "Ask the card owner to unfreeze the card in the Mooring app.",
    retry: "after_owner_action",
  },
  cancelled: {
    title: "The card is cancelled",
    cause: CARD_ERRORS[4]!,
    fix: "Cancellation is permanent: ask the owner for a new card and pay from that one.",
    retry: "after_owner_action",
  },
  expired: {
    title: "The card has expired",
    cause: CARD_ERRORS[5]!,
    fix: "Ask the card owner to extend the expiry in the card's policy.",
    retry: "after_owner_action",
  },
  not_allowlisted: {
    title: "The merchant is not on the card's allowlist",
    cause: CARD_ERRORS[6]!,
    fix: "Ask the card owner to allow this merchant.",
    retry: "after_owner_action",
  },
  over_per_tx_cap: {
    title: "The payment is over the card's per-transaction cap",
    cause: CARD_ERRORS[7]!,
    fix: "Ask the card owner to raise the per-transaction cap, or pay a cheaper offer.",
    retry: "after_owner_action",
  },
  over_budget: {
    title: "The card's budget for this period is used up",
    cause: CARD_ERRORS[8]!,
    fix: "Wait until the period resets, or ask the card owner to raise the budget.",
    retry: "after_owner_action",
  },
  wrong_token: {
    title: "The seller asks for a token the card does not hold",
    cause: "The payment asset differs from the card's token.",
    fix: "Ask the card owner for a card holding that token, or pay a seller that takes the card's USDC.",
    retry: "after_owner_action",
  },
  insufficient_balance: {
    title: "The card does not hold enough USDC",
    cause: "The card's balance is lower than the price.",
    fix: "Ask the card owner to fund the card.",
    retry: "after_owner_action",
  },
  bad_signature: {
    title: "The signature does not match the card's agent key",
    cause: CARD_ERRORS[1]!,
    fix: "Check that the agent secret belongs to this card's signer; the owner can rotate the signer in the app.",
    retry: "never",
  },
  wrong_context: {
    title: "The card does not sign this kind of action",
    cause: CARD_ERRORS[2]!,
    fix: "Only a single USDC transfer from the card can be paid; do not send this request again.",
    retry: "never",
  },
  stopped: {
    stage: "guard",
    title: "Payments are stopped on this machine",
    cause: "The local stop switch is on.",
    fix: "Run `mooring resume` once it is safe to pay again.",
    retry: "after_owner_action",
  },
  daily_cap: {
    stage: "guard",
    title: "The local daily cap would be exceeded",
    cause: "This payment does not fit under the local daily cap.",
    fix: "Wait until the next UTC day, or raise the local daily cap.",
    retry: "later",
  },
  total_cap: {
    stage: "guard",
    title: "The local total cap would be exceeded",
    cause: "This payment does not fit under the local total cap.",
    fix: "Raise the local total cap before paying again.",
    retry: "later",
  },
  max_per_tx: {
    stage: "guard",
    title: "The payment is over the local per-payment cap",
    cause: "The price is higher than the local per-payment cap.",
    fix: "Raise the local per-payment cap, or pay a cheaper offer.",
    retry: "later",
  },
  seller_refused: {
    stage: "seller",
    title: "The seller refused the payment",
    cause: "The seller rejected the signed payment before broadcasting it; nothing was spent.",
    fix: "Try again later, or contact the seller.",
    retry: "later",
  },
  not_payable: {
    stage: "seller",
    title: "The seller's payment terms cannot be paid from this card",
    cause: "The 402 response carries no x402 or MPP offer this card can pay; nothing was spent.",
    fix: "Check the URL and the network, or try again later.",
    retry: "later",
  },
  agent_unfunded: {
    stage: "network",
    title: "The agent account has no XLM",
    cause: "The agent account pays the network fee for this payment and it is not funded.",
    fix: "Fund the agent account with XLM for the network fee (testnet: use https://friendbot.stellar.org).",
    retry: "after_owner_action",
  },
  sequence_conflict: {
    stage: "network",
    title: "The agent account's sequence number moved",
    cause: "Another transaction from the agent key got there first; nothing was spent.",
    fix: "Pay again now, one payment at a time per agent key.",
    retry: "now",
  },
  fee_ceiling: {
    stage: "verify",
    title: "The facilitator's fee ceiling was exceeded",
    cause:
      "The transaction needed more resource fee than the facilitator sponsors. Usually storage rent came due: " +
      "the card instance or the shared card code entry was archived or dropped below its TTL threshold, and the " +
      "restore or the 30-day extension is paid in the same transaction.",
    fix:
      "Make one agent-paid (MPP) payment from the card, or have the owner restore (`stellar contract restore`) " +
      "or extend (`stellar contract extend`) both the card instance (`--id`) and the shared card code " +
      "(`--wasm-hash`), then retry. `stellar ledger entry fetch` shows both TTLs.",
    retry: "later",
  },
  unconfirmed: {
    stage: "network",
    title: "The payment is unconfirmed",
    cause: "The settlement state is unknown, so the money may have moved.",
    fix: "Do not pay again: check the card's activity or the transaction on a Stellar explorer first.",
    retry: "never",
  },
  pubnet_locked: {
    stage: "config",
    title: "Pubnet is locked",
    cause: "Payments on stellar:pubnet are off unless explicitly allowed.",
    fix: "Use stellar:testnet, or set MOORING_ALLOW_PUBNET=1 (CLI: --allow-pubnet) together with an RPC URL.",
    retry: "after_owner_action",
  },
  rpc_required: {
    stage: "config",
    title: "An RPC URL is required",
    cause: "stellar:pubnet has no default RPC.",
    fix: "Provide the RPC URL of your pubnet RPC provider.",
    retry: "after_owner_action",
  },
  invalid_network: {
    stage: "config",
    title: "Unknown network",
    cause: "The network is neither stellar:testnet nor stellar:pubnet.",
    fix: "Set the network to stellar:testnet or stellar:pubnet.",
    retry: "after_owner_action",
  },
  unknown: {
    title: "The payment failed",
    cause: "The failure is not one Mooring recognises.",
    fix: "Try again later; if it keeps failing, check the card's status and the seller.",
    retry: "later",
  },
};

interface Context {
  stage?: Explanation["stage"];
  detail?: string;
  card?: string;
  merchant?: DeniedMerchant;
  appUrl?: string;
}

/** Longest detail line carried into a cause. */
const DETAIL_MAX = 200;

/** The host's auth-failure phrase, capturing the account that failed. */
const FAILED_ACCOUNT = /failed account authentication with error"?,\s*(C[A-Z2-7]{55})\b/;

/*
 * The client's own error texts (`denial.ts`), as they reach an agent that only
 * has the printed line, with or without the error class name (`Error:`, `CardPolicyDenied:`,
 * `GuardDenied:`, `PaymentError:`) in front.
 */
const CARD_MESSAGE = /^(?:\w*(?:Error|Denied): )?card policy denied \((\w+)\) at (precheck|simulate|verify|settle)\b/;
const GUARD_MESSAGE = /^(?:\w*(?:Error|Denied): )?guard refused \((\w+)\)(?: before signing: (.*))?/;
const PAYMENT_MESSAGE = /^(?:\w*(?:Error|Denied): )?payment (unconfirmed|rejected)(?: \(tx (\w+)\))?(?:: (.*))?/;
// `network.ts`'s `PubnetLocked` and the MCP server's refusals start with their code.
const CONFIG_MESSAGE = /^(?:(?:\w*(?:Error|Denied)|PubnetLocked): )?(pubnet_locked|rpc_required|invalid_network)[: ]/;

/** How a facilitator says the transaction costs more than it sponsors. */
const FEE_CEILING = /fee[_ ]exceeds|exceeds the maximum/i;

/** Causes that the detail adds nothing to: the table already says it all. */
const FIXED_CAUSE: ReadonlySet<ExplanationCode> = new Set([
  "frozen", "cancelled", "expired", "not_allowlisted", "over_per_tx_cap", "over_budget",
  "wrong_token", "insufficient_balance", "bad_signature", "wrong_context",
]);

function explain(code: ExplanationCode, ctx: Context): Explanation {
  const entry = TABLE[code];
  const result: Explanation = { code, ...entry };
  if (ctx.stage) result.stage = ctx.stage;

  const line = ctx.detail?.split("\n")[0]?.trim().slice(0, DETAIL_MAX);
  if (line && !FIXED_CAUSE.has(code)) result.cause = `${entry.cause} (${line})`;

  if (code === "agent_unfunded") {
    const agent = /\bG[A-Z2-7]{55}\b/.exec(ctx.detail ?? "")?.[0];
    if (agent) {
      result.fix = `Fund the agent account with XLM for the network fee (testnet: https://friendbot.stellar.org?addr=${agent})`;
    }
  }

  const appUrl = ctx.appUrl ?? DEFAULT_APP_URL;
  if (code === "not_allowlisted" && ctx.card && ctx.merchant?.url && appUrl) {
    result.fixUrl = allowMerchantUrl(appUrl, ctx.card, ctx.merchant.url);
  }
  return result;
}

/** The code a `PaymentError`'s detail names, or `undefined`. */
function paymentCode(detail: string): ExplanationCode | undefined {
  if (detail.startsWith("seller_refused:")) return "seller_refused";
  if (detail.startsWith("not_payable:")) return "not_payable";
  if (detail.startsWith("agent_unfunded")) return "agent_unfunded";
  if (detail.startsWith("sequence_conflict")) return "sequence_conflict";
  if (FEE_CEILING.test(detail)) return "fee_ceiling";
  return undefined;
}

/** A `PaymentError`'s explanation, or `undefined` for a rejection its detail does not classify. */
function explainPayment(kind: string, detail: string, transaction?: string): Explanation | undefined {
  // Checked first: whatever the detail says, the money may have moved.
  if (kind === "unconfirmed") return explain("unconfirmed", { detail: transaction ? `tx ${transaction}` : detail });
  const code = paymentCode(detail);
  if (!code) return undefined;
  return explain(code, { detail: code === "seller_refused" ? detail.slice("seller_refused:".length) : detail });
}

/** The explanation of one of the client's own error texts, or `undefined`. */
function explainMessage(message: string): Explanation | undefined {
  const payment = PAYMENT_MESSAGE.exec(message);
  if (payment) return explainPayment(payment[1]!, payment[3] ?? "", payment[2]);
  const card = CARD_MESSAGE.exec(message);
  if (card && Object.hasOwn(TABLE, card[1]!)) {
    return explain(card[1] as ExplanationCode, { stage: card[2] as DenialStage, detail: message });
  }
  const guard = GUARD_MESSAGE.exec(message);
  if (guard && Object.hasOwn(TABLE, guard[1]!)) return explain(guard[1] as ExplanationCode, { detail: guard[2] });
  return undefined;
}

function explainError(err: Error): Explanation {
  if (err instanceof CardPolicyDenied) {
    return explain(err.reason, {
      stage: err.stage,
      detail: err.detail,
      card: err.card,
      merchant: err.merchant,
      appUrl: err.appUrl,
    });
  }
  if (err instanceof GuardDenied) {
    const amounts = `${err.attempted} USDC attempted${err.limit !== undefined ? `, limit ${err.limit}` : ""}`;
    return explain(err.reason, { detail: err.detail ? `${amounts} — ${err.detail}` : amounts });
  }
  if (err instanceof PaymentError) {
    const known = explainPayment(err.kind, err.detail ?? "", err.transaction);
    if (known) return known;
  }
  const own = explainMessage(err.message);
  if (own) return own;
  const config = CONFIG_MESSAGE.exec(err.message)?.[1];
  if (config) return explain(config as ExplanationCode, {});
  // The card is whichever account the host says failed authentication.
  const card = FAILED_ACCOUNT.exec(err.message)?.[1];
  if (card) {
    const denial = cardDenialFromText(err.message, "simulate", {
      card,
      merchant: { payTo: "", amount: "", network: "" },
    });
    if (denial) return explain(denial.reason, { stage: denial.stage });
  }
  return explain(FEE_CEILING.test(err.message) ? "fee_ceiling" : "unknown", { detail: err.message });
}

/**
 * One structured explanation for every refusal the client can produce: a
 * thrown error, or a code (with what is known about the payment).
 */
export function explainDenial(
  input: Error | { code: string; card?: string; merchant?: DeniedMerchant; appUrl?: string; detail?: string },
): Explanation {
  if (input instanceof Error) return explainError(input);
  const code = Object.hasOwn(TABLE, input.code) ? (input.code as ExplanationCode) : "unknown";
  return explain(code, input);
}
