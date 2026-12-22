import { describe, expect, it } from "vitest";
import { CARD_ERROR_CODES, CardPolicyDenied, type DenialStage } from "../src/denial.js";
import {
  SELLER_REFUSAL_MARKER,
  cardDenialFromText,
  classifySellerRefusal,
  denialFromSimulation,
  type TextDenialContext,
} from "../src/denial-from-sim.js";
import { explainDenial } from "../src/explain.js";
import { authFailureEvents, tokenFailureEvents } from "./fixtures/events.js";

const CARD = "CAJPWJBFBM6WMYZBRURA7VW3GKSLMHTHIIZIRFVFKUSAPWX4526YAHCJ";
const OTHER = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const SERVICE_URL = "https://api.test/quote";

const ctx: TextDenialContext = {
  card: CARD,
  merchant: {
    payTo: "GAW3KSJBGKNWH4LMUQRXBCSAUL4YUAF4LEHMONMDXFBMA3I524NXLOIG",
    amount: "10000",
    network: "stellar:testnet",
    url: SERVICE_URL,
  },
};

/** The host diagnostic of `account` failing authentication with `error`. */
const authFailure = (error: string, account = CARD) =>
  [
    "HostError: Error(Auth, InvalidAction)",
    "",
    "Event log (newest first):",
    `   0: [Diagnostic Event] contract:${OTHER}, topics:[error, Error(Auth, InvalidAction)], ` +
      `data:["failed account authentication with error", ${account}, ${error}]`,
  ].join("\n");

/** The same diagnostic as the seller relays it in its 402 problem detail. */
const refused = (reason: string) => `${SELLER_REFUSAL_MARKER}: ${reason}.`;

/** What an agent acts on: the explanation's code, stage and retry advice. */
const verdict = (denial: CardPolicyDenied | null) => {
  expect(denial).toBeInstanceOf(CardPolicyDenied);
  const { code, stage, retry } = explainDenial(denial!);
  return { contractError: denial!.contractError, code, stage, retry };
};

describe("classifySellerRefusal", () => {
  /** Paying again cannot help when the key or the action is wrong; the rest is the owner's to change. */
  const retryFor = (reason: string) =>
    reason === "bad_signature" || reason === "wrong_context" ? "never" : "after_owner_action";

  for (const [n, reason] of Object.entries(CARD_ERROR_CODES)) {
    it(`reads the card's error #${n} as ${reason} at verify`, () => {
      const denial = classifySellerRefusal(refused(`simulation failed: ${authFailure(`Error(Contract, #${n})`)}`), ctx);
      expect(verdict(denial)).toEqual({
        contractError: Number(n),
        code: reason,
        stage: "verify",
        retry: retryFor(reason),
      });
      expect(denial).toMatchObject({ card: CARD, merchant: ctx.merchant });
    });
  }

  it("is null without the verification marker, even when the card's failure is in the text", () => {
    expect(classifySellerRefusal(authFailure("Error(Contract, #6)"), ctx)).toBeNull();
  });

  it("is null for a verification refusal that carries no card failure", () => {
    expect(classifySellerRefusal(refused("transaction rejected by the network: tx_bad_seq"), ctx)).toBeNull();
    expect(classifySellerRefusal(refused("simulation failed: HostError: Error(Contract, #6)"), ctx)).toBeNull();
  });

  it("is null when the account that failed authentication is not this card", () => {
    expect(classifySellerRefusal(refused(authFailure("Error(Contract, #6)", OTHER)), ctx)).toBeNull();
  });

  it("is null when the card's failure is not one of its policy codes", () => {
    expect(classifySellerRefusal(refused(authFailure("Error(Contract, #9)")), ctx)).toBeNull();
    expect(classifySellerRefusal(refused(authFailure("Error(Auth, InvalidAction)")), ctx)).toBeNull();
  });
});

describe("cardDenialFromText", () => {
  const stages: DenialStage[] = ["precheck", "simulate", "verify", "settle"];
  for (const stage of stages) {
    it(`keeps the stage it was read at: ${stage}`, () => {
      const denial = cardDenialFromText(authFailure("Error(Contract, #8)"), stage, ctx);
      expect(verdict(denial)).toEqual({ contractError: 8, code: "over_budget", stage, retry: "after_owner_action" });
      expect(cardDenialFromText("HostError: Error(Budget, ExceededLimit)", stage, ctx)).toBeNull();
    });
  }

  it("takes the detail from the context, else the text's first line", () => {
    const text = authFailure("Error(Contract, #3)");
    expect(cardDenialFromText(text, "verify", ctx)!.detail).toBe("HostError: Error(Auth, InvalidAction)");
    expect(cardDenialFromText(text, "verify", { ...ctx, detail: "seller line" })!.detail).toBe("seller line");
  });

  it("links the allow page of the given app for a merchant that is not allowlisted", () => {
    const denial = cardDenialFromText(authFailure("Error(Contract, #6)"), "simulate", {
      ...ctx,
      appUrl: "https://app.test",
    });
    expect(explainDenial(denial!).fixUrl).toBe(`https://app.test/allow?card=${CARD}&url=${encodeURIComponent(SERVICE_URL)}`);
  });

  it("carries no allow link when the context has no merchant url", () => {
    const { url: _url, ...merchant } = ctx.merchant;
    const denial = cardDenialFromText(authFailure("Error(Contract, #6)"), "simulate", { ...ctx, merchant });
    expect(denial!.merchant).toEqual(merchant);
    expect(denial!.merchant).not.toHaveProperty("url");
    expect(denial!.message).not.toContain("/allow");
    expect(explainDenial(denial!).fixUrl).toBeUndefined();
  });
});

describe("denialFromSimulation", () => {
  const events = (code: number, account = CARD) => authFailureEvents(account, code);
  const err = new Error("Stellar simulation failed: HostError: Error(Auth, InvalidAction)");
  const from = (sim: unknown, e: unknown = err) =>
    denialFromSimulation(sim as never, e, CARD, ctx.merchant, "https://app.test");

  it("reads every policy code from the diagnostic events", () => {
    for (const [n, reason] of Object.entries(CARD_ERROR_CODES)) {
      const denial = from({ error: "x", events: events(Number(n)) });
      expect(denial).toMatchObject({
        reason,
        stage: "simulate",
        contractError: Number(n),
        merchant: ctx.merchant,
        card: CARD,
        appUrl: "https://app.test",
      });
    }
  });

  it("falls back to the text when no event names the card", () => {
    const text = new Error(authFailure("Error(Contract, #3)"));
    for (const sim of [
      undefined,
      { error: "x" },
      { error: "x", events: [] },
      { error: "x", events: events(6, OTHER) },
      { error: "x", events: tokenFailureEvents(CARD) },
    ]) {
      expect(from(sim, text)).toMatchObject({ reason: "frozen", stage: "simulate" });
      expect(from(sim)).toBeNull();
    }
  });

  it("is null for a card error that is not a policy code", () => {
    expect(from({ error: "x", events: events(9) })).toBeNull();
  });
});
