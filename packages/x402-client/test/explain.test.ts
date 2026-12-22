import { describe, expect, it } from "vitest";
import { explainDenial, type ExplanationCode } from "../src/explain.js";
import {
  CardPolicyDenied,
  DEFAULT_APP_URL,
  GuardDenied,
  PaymentError,
  allowMerchantUrl,
} from "../src/denial.js";
import * as index from "../src/index.js";

const CARD = "CAJPWJBFBM6WMYZBRURA7VW3GKSLMHTHIIZIRFVFKUSAPWX4526YAHCJ";
const AGENT = "GBSVTVRQ4AEFRNGH2MIOOWZSAVLZKOKNKI4UAGSMBZSNRP4I3FL3ELYP";
const URL_ = "https://api.test/weather?q=secret";

describe("explainDenial by code", () => {
  const table: Array<[ExplanationCode, string]> = [
    ["frozen", "after_owner_action"],
    ["cancelled", "after_owner_action"],
    ["expired", "after_owner_action"],
    ["not_allowlisted", "after_owner_action"],
    ["over_per_tx_cap", "after_owner_action"],
    ["over_budget", "after_owner_action"],
    ["wrong_token", "after_owner_action"],
    ["insufficient_balance", "after_owner_action"],
    ["bad_signature", "never"],
    ["wrong_context", "never"],
    ["stopped", "after_owner_action"],
    ["daily_cap", "later"],
    ["total_cap", "later"],
    ["max_per_tx", "later"],
    ["seller_refused", "later"],
    ["not_payable", "later"],
    ["agent_unfunded", "after_owner_action"],
    ["sequence_conflict", "now"],
    ["fee_ceiling", "later"],
    ["unconfirmed", "never"],
    ["pubnet_locked", "after_owner_action"],
    ["rpc_required", "after_owner_action"],
    ["invalid_network", "after_owner_action"],
    ["unknown", "later"],
  ];

  it.each(table)("%s → retry %s", (code, retry) => {
    const e = explainDenial({ code });
    expect(e.code).toBe(code);
    expect(e.retry).toBe(retry);
    expect(e.title).not.toBe("");
    expect(e.title).not.toContain("\n");
    expect(e.cause).not.toBe("");
    expect(e.fix).not.toBe("");
    expect(e.fixUrl).toBeUndefined();
  });

  it("marks the config codes with stage config", () => {
    for (const code of ["pubnet_locked", "rpc_required", "invalid_network"]) {
      expect(explainDenial({ code }).stage).toBe("config");
    }
  });

  it("over_budget's fix mentions the period reset; stopped's fix names `mooring resume`", () => {
    expect(explainDenial({ code: "over_budget" }).fix).toMatch(/period resets/);
    expect(explainDenial({ code: "stopped" }).fix).toContain("mooring resume");
  });

  it("an unrecognised code is unknown, and prototype keys are not codes", () => {
    expect(explainDenial({ code: "nope" }).code).toBe("unknown");
    expect(explainDenial({ code: "toString" }).code).toBe("unknown");
  });

  it("carries the first line of a detail into the cause", () => {
    const e = explainDenial({ code: "seller_refused", detail: "price changed\nstack trace" });
    expect(e.cause).toContain("price changed");
    expect(e.cause).not.toContain("stack trace");
  });
});

describe("explainDenial allow link", () => {
  it("links not_allowlisted with a card and a merchant URL", () => {
    const e = explainDenial({ code: "not_allowlisted", card: CARD, merchant: { payTo: "GX", url: URL_ } });
    expect(e.fixUrl).toBe(allowMerchantUrl(DEFAULT_APP_URL, CARD, URL_));
  });

  it("uses the given app URL", () => {
    const e = explainDenial({ code: "not_allowlisted", card: CARD, merchant: { payTo: "GX", url: URL_ }, appUrl: "https://x.test" });
    expect(e.fixUrl).toBe(allowMerchantUrl("https://x.test", CARD, URL_));
  });

  it("has no link without a card, without a merchant URL, or for another code", () => {
    const merchant = { payTo: "GX", url: URL_ };
    expect(explainDenial({ code: "not_allowlisted", merchant }).fixUrl).toBeUndefined();
    expect(explainDenial({ code: "not_allowlisted", card: CARD, merchant: { payTo: "GX" } }).fixUrl).toBeUndefined();
    expect(explainDenial({ code: "frozen", card: CARD, merchant }).fixUrl).toBeUndefined();
  });

  it("links a CardPolicyDenied that was built with its card", () => {
    const err = new CardPolicyDenied("not_allowlisted", "precheck", { card: CARD, merchant: { payTo: "GX", url: URL_ } });
    expect(explainDenial(err).fixUrl).toBe(allowMerchantUrl(DEFAULT_APP_URL, CARD, URL_));
  });
});

describe("explainDenial by error", () => {
  it("maps a CardPolicyDenied with its stage", () => {
    const e = explainDenial(new CardPolicyDenied("over_budget", "simulate"));
    expect(e).toMatchObject({ code: "over_budget", stage: "simulate", retry: "after_owner_action" });
  });

  it("keeps the detail of an unknown card denial", () => {
    const e = explainDenial(new CardPolicyDenied("unknown", "precheck", { detail: "pre-check unavailable: rpc down" }));
    expect(e.cause).toContain("pre-check unavailable: rpc down");
  });

  it("maps a GuardDenied, with the amounts", () => {
    const e = explainDenial(new GuardDenied("daily_cap", { card: CARD, attempted: "0.001", limit: "0.0005" }));
    expect(e).toMatchObject({ code: "daily_cap", stage: "guard", retry: "later" });
    expect(e.cause).toContain("0.001 USDC");
    expect(e.cause).toContain("0.0005");
  });

  it("maps a seller refusal", () => {
    const e = explainDenial(new PaymentError({ kind: "rejected", detail: "seller_refused: out of stock" }));
    expect(e).toMatchObject({ code: "seller_refused", stage: "seller", retry: "later" });
    expect(e.cause).toContain("out of stock");
  });

  it("maps not_payable and sequence_conflict", () => {
    expect(explainDenial(new PaymentError({ kind: "rejected", detail: "not_payable: no offer" })).code).toBe("not_payable");
    expect(explainDenial(new PaymentError({ kind: "rejected", detail: "sequence_conflict" })).code).toBe("sequence_conflict");
  });

  it("maps an unfunded agent and points at friendbot for its address", () => {
    const detail = `agent_unfunded: ${AGENT} has no XLM for the network fee (testnet: fund it with friendbot)`;
    const e = explainDenial(new PaymentError({ kind: "rejected", detail }));
    expect(e.code).toBe("agent_unfunded");
    expect(e.fix).toContain(`testnet: https://friendbot.stellar.org?addr=${AGENT}`);
    expect(e.cause).toContain(AGENT);
  });

  it("maps an unconfirmed payment: money may have moved, never retry, names the tx", () => {
    const e = explainDenial(
      new PaymentError({ kind: "unconfirmed", transaction: "abcd", detail: "seller_refused: transaction not confirmed" }),
    );
    expect(e).toMatchObject({ code: "unconfirmed", retry: "never" });
    expect(e.cause).toContain("money may have moved");
    expect(e.cause).toContain("abcd");
  });

  it("reads the card's own auth failure out of free text", () => {
    const err = new Error(
      `Stellar simulation failed: HostError ["failed account authentication with error", ${CARD}, Error(Contract, #3)]`,
    );
    expect(explainDenial(err)).toMatchObject({ code: "frozen", stage: "simulate" });
  });

  it("does not read a bare contract error as a card verdict", () => {
    expect(explainDenial(new Error("Error(Contract, #3)")).code).toBe("unknown");
  });

  it.each(["pubnet_locked", "rpc_required", "invalid_network"])("recognises %s from an error message", (code) => {
    expect(explainDenial(new Error(`${code}: set it`)).code).toBe(code);
    expect(explainDenial(new Error(`${code} is required`)).code).toBe(code);
    expect(explainDenial(new Error(`${code}ish`)).code).toBe("unknown");
  });

  it("is unknown for anything else", () => {
    const e = explainDenial(new Error("something else"));
    expect(e).toMatchObject({ code: "unknown", retry: "later" });
    expect(e.cause).toContain("something else");
  });

  it("reads its own card denial message", () => {
    const err = new CardPolicyDenied("frozen", "verify", { contractError: 3, detail: "facilitator said no" });
    for (const text of [err.message, String(err)]) {
      expect(explainDenial(new Error(text))).toMatchObject({ code: "frozen", stage: "verify", retry: "after_owner_action" });
    }
  });

  it("reads its own guard refusal message, with the amounts", () => {
    const err = new GuardDenied("daily_cap", { card: CARD, attempted: "0.001", limit: "0.0005" });
    for (const text of [err.message, String(err)]) {
      const e = explainDenial(new Error(text));
      expect(e).toMatchObject({ code: "daily_cap", stage: "guard", retry: "later" });
      expect(e.cause).toContain("0.001 USDC");
    }
  });

  it("never says to retry an unconfirmed payment message", () => {
    for (const opts of [
      { transaction: "abcd", detail: "seller_refused: transaction not confirmed" },
      { detail: "socket closed" },
      {},
    ]) {
      const { message } = new PaymentError({ kind: "unconfirmed", ...opts });
      for (const text of [message, `PaymentError: ${message}`]) {
        expect(explainDenial(new Error(text))).toMatchObject({ code: "unconfirmed", retry: "never" });
      }
    }
    expect(explainDenial(new Error("payment unconfirmed (tx abcd)")).cause).toContain("tx abcd");
  });

  it("classifies the detail of its own rejected payment message", () => {
    const { message } = new PaymentError({ kind: "rejected", detail: "seller_refused: out of stock" });
    const e = explainDenial(new Error(message));
    expect(e).toMatchObject({ code: "seller_refused", stage: "seller", retry: "later" });
    expect(e.cause).toContain("out of stock");
  });

  it("is exported from the package index", () => {
    expect(index.explainDenial).toBe(explainDenial);
  });
});

describe("explainDenial fee_ceiling", () => {
  const texts = [
    "invalid_exact_stellar_payload_fee_exceeds_maximum",
    "transaction fee exceeds 50000 stroops",
    "the resource fee exceeds the maximum",
  ];

  it.each(texts)("reads a facilitator rejection saying %s", (detail) => {
    const error = new PaymentError({ kind: "rejected", detail });
    const { message } = error;
    for (const input of [error, new Error(message), new Error(`PaymentError: ${message}`), new Error(detail)]) {
      const e = explainDenial(input);
      expect(e).toMatchObject({
        code: "fee_ceiling",
        title: "The facilitator's fee ceiling was exceeded",
        retry: "later",
      });
      expect(e.cause).toContain("storage rent came due");
      expect(e.cause).toContain(detail);
      expect(e.fix).toContain("stellar contract extend");
      expect(e.fixUrl).toBeUndefined();
    }
  });

  it("an unconfirmed payment stays unconfirmed whatever its text says", () => {
    expect(explainDenial(new PaymentError({ kind: "unconfirmed", detail: texts[0] })).code).toBe("unconfirmed");
  });
});
