import { CardPolicyDenied, GuardDenied, PaymentError, type PayResult, type pay } from "@mooring-live/x402-client";
import { describe, expect, it, vi } from "vitest";
import { createMooringTools, type ToolDeps } from "../src/tools.js";
import { AGENT, CARD, MERCHANT, USDC, config, deps, receipt } from "./helpers.js";

const URL_QUOTE = "https://api.example.com/quote";

function settled(body = '{"quote":1}'): PayResult {
  return {
    response: new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    protocol: "x402",
    settlement: { txHash: "abc123", amount: "10000", payTo: MERCHANT, asset: USDC, network: "stellar:testnet" },
    receipt,
  };
}

/** A `pay` that reports a settled receipt, like the client does. */
const paying = (result: () => PayResult) =>
  vi.fn<typeof pay>(async (_url, _init, opts) => {
    const out = result();
    if (out.receipt) opts.onReceipt?.(out.receipt);
    return out;
  });

const throwing = (err: Error) =>
  vi.fn<typeof pay>(async () => {
    throw err;
  });

async function run(over: Partial<ToolDeps>, args: Parameters<ReturnType<typeof createMooringTools>["pay"]>[0] = { url: URL_QUOTE }) {
  const d = deps(over);
  const result = await createMooringTools(d).pay(args);
  // The agent secret never reaches a result.
  expect(JSON.stringify(result)).not.toContain(AGENT.secret());
  return { result, d };
}

describe("pay", () => {
  it("pays and returns the settlement in USDC with the body", async () => {
    const pay = paying(() => settled());
    const { result, d } = await run({ pay });
    expect(result).toEqual({
      ok: true,
      data: {
        protocol: "x402",
        amount: "0.001",
        payTo: MERCHANT,
        txHash: "abc123",
        status: 200,
        contentType: "application/json",
        body: '{"quote":1}',
        truncated: false,
        receiptId: "r1",
      },
    });
    expect(d.appendReceipt).toHaveBeenCalledTimes(1);
    expect(d.appendReceipt).toHaveBeenCalledWith("/state", receipt);
  });

  it("hands the request, the card, the agent key and the guard to the client", async () => {
    const pay = paying(() => settled());
    const { d } = await run(
      { pay },
      { url: URL_QUOTE, method: "POST", body: '{"a":1}', headers: { "content-type": "application/json" } },
    );
    const [url, init, opts] = pay.mock.calls[0]!;
    expect(url).toBe(URL_QUOTE);
    expect(init).toEqual({ method: "POST", body: '{"a":1}', headers: { "content-type": "application/json" } });
    expect(opts).toMatchObject({
      card: CARD,
      network: "stellar:testnet",
      rpcUrl: "https://soroban-testnet.stellar.org",
      appUrl: "https://app.example.com",
    });
    expect(opts.agent.publicKey()).toBe(AGENT.publicKey());
    expect(opts.guard).toBe(d.guard);
  });

  it("reports a free response without settlement fields", async () => {
    const pay = paying(() => ({ response: new Response("hi"), protocol: "none", settlement: null, receipt: null }));
    const { result, d } = await run({ pay });
    expect(result).toEqual({
      ok: true,
      data: { protocol: "none", status: 200, contentType: "text/plain;charset=UTF-8", body: "hi", truncated: false },
    });
    expect(d.appendReceipt).not.toHaveBeenCalled();
  });

  it("truncates a long body to 16 384 characters", async () => {
    const { result } = await run({ pay: paying(() => settled("x".repeat(20_000))) });
    expect(result).toMatchObject({ ok: true, data: { body: "x".repeat(16_384), truncated: true } });
  });

  it("does not call a body of exactly 16 384 characters truncated", async () => {
    const { result } = await run({ pay: paying(() => settled("x".repeat(16_384))) });
    expect(result).toMatchObject({ ok: true, data: { truncated: false } });
  });

  it("still reports the payment when the body cannot be read", async () => {
    const broken = new ReadableStream({
      pull(controller) {
        controller.error(new TypeError("terminated"));
      },
    });
    const { result } = await run({ pay: paying(() => ({ ...settled(), response: new Response(broken) })) });
    expect(result).toMatchObject({ ok: true, data: { txHash: "abc123", amount: "0.001", truncated: true } });
  });

  it("explains a guard refusal", async () => {
    const err = new GuardDenied("daily_cap", { card: CARD, attempted: "0.001", limit: "1" });
    const { result } = await run({ pay: throwing(err) });
    expect(result).toMatchObject({ ok: false, denial: { code: "daily_cap" } });
  });

  it("explains a card refusal with the allow link", async () => {
    const err = new CardPolicyDenied("not_allowlisted", "precheck", {
      card: CARD,
      merchant: { payTo: MERCHANT, url: URL_QUOTE },
      appUrl: "https://app.example.com",
    });
    const { result } = await run({ pay: throwing(err) });
    expect(result).toMatchObject({
      ok: false,
      denial: { code: "not_allowlisted", fixUrl: expect.stringContaining(`/allow?card=${CARD}`) },
    });
  });

  it("explains a seller refusal", async () => {
    const err = new PaymentError({ kind: "rejected", detail: "seller_refused: nope" });
    const { result } = await run({ pay: throwing(err) });
    expect(result).toMatchObject({ ok: false, denial: { code: "seller_refused" } });
  });

  it("reports other failures as transport errors without the secret or the RPC URL", async () => {
    const rpcUrl = "https://rpc.example.com/key-123";
    const err = new TypeError(`fetch failed ${rpcUrl} ${AGENT.secret()}`);
    const { result } = await run({ pay: throwing(err), config: { ...config, rpcUrl } });
    expect(result).toMatchObject({ ok: false, error: "transport" });
    expect(JSON.stringify(result)).not.toContain("key-123");
  });

  it("scrubs the secret out of a denial's detail", async () => {
    const err = new PaymentError({ kind: "rejected", detail: `seller_refused: ${AGENT.secret()}` });
    await run({ pay: throwing(err) });
  });

  it("needs the agent secret", async () => {
    const pay = paying(() => settled());
    const { result } = await run({ pay, config: { ...config, agentSecret: undefined } });
    expect(result).toMatchObject({ ok: false, error: "config", message: expect.stringContaining("MOORING_AGENT_SECRET") });
    expect(pay).not.toHaveBeenCalled();
  });

  it.each([
    ["pubnet_locked", { allowPubnet: false, rpcUrl: "https://rpc.example.com" }],
    ["rpc_required", { allowPubnet: true, rpcUrl: undefined }],
  ])("refuses pubnet with %s before paying", async (code, over) => {
    const pay = paying(() => settled());
    const { result } = await run({ pay, config: { ...config, network: "stellar:pubnet", ...over } });
    expect(result).toMatchObject({ ok: false, denial: { code } });
    expect(pay).not.toHaveBeenCalled();
  });
});
