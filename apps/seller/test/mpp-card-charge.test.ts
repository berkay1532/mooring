import { afterEach, describe, expect, it, vi } from "vitest";
import { Address, Asset, Keypair, Operation, StrKey, xdr } from "@stellar/stellar-sdk";
import { cardChargeMethod } from "@mooring-live/x402-client";
import { Challenge, Receipt } from "mppx";
import type { ChargeRpc } from "../src/mpp-card-charge.js";
import {
  CARD,
  LATEST_LEDGER,
  NULL_ACCOUNT,
  PAY_TO,
  TX_HASH,
  USDC,
  envelopeOf,
  fakeChargeRpc,
  rebuild,
  sellerApp,
  stubClientRpc,
  withEnvelope,
} from "./fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
});

/** The card's `__check_auth` refusing a payment, as the RPC reports it. */
const cardRejection = (code: number) =>
  [
    "HostError: Error(Auth, InvalidAction)",
    "",
    "Event log (newest first):",
    `   0: [Diagnostic Event] contract:${USDC}, topics:[error, Error(Auth, InvalidAction)], ` +
      `data:["failed account authentication with error", ${CARD}, Error(Contract, #${code})]`,
  ].join("\n");

/**
 * Asks the seller for terms and pays them with the client's real charge
 * method, against a stubbed RPC: `payer` is the card (agent signs for it) or,
 * when `"agent"`, the agent's own account is the transfer's `from`.
 */
async function credentialFor(app: ReturnType<typeof sellerApp>, payer: "card" | "agent" = "card") {
  const agent = Keypair.random();
  stubClientRpc();
  const first = await app.request("/quote/mpp");
  expect(first.status).toBe(402);
  const challenge = Challenge.fromResponse(first);
  const method = cardChargeMethod(
    {
      card: payer === "card" ? CARD : agent.publicKey(),
      agent,
      network: "stellar:testnet",
      usdc: USDC,
      precheck: false,
    },
    { latestLedger: async () => LATEST_LEDGER },
  );
  const credential = await method.createCredential({ challenge: challenge as never });
  /** Another credential for the same challenge (a client's retry). */
  const again = () => method.createCredential({ challenge: challenge as never });
  return { agent, credential, again };
}

const paid = (app: ReturnType<typeof sellerApp>, credential: string) =>
  app.request("/quote/mpp", { headers: { Authorization: credential } });

/** The problem detail (and `details.why`) of a refused credential, which comes with a fresh challenge. */
async function refusal(res: Response): Promise<{ detail: string; why: string }> {
  expect(res.status).toBe(402);
  expect(res.headers.get("WWW-Authenticate")).toMatch(/^Payment /);
  const body = await res.json();
  return { detail: String(body.detail), why: String(body.details?.why ?? "") };
}

describe("card-aware MPP charge", () => {
  it("accepts a card-paid pull credential and returns a Payment-Receipt with the tx hash", async () => {
    const rpc = fakeChargeRpc();
    const app = sellerApp(rpc);
    const { credential } = await credentialFor(app, "card");
    expect(credential).toMatch(/^Payment /);

    const res = await paid(app, credential);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ paidWith: "mpp", quote: expect.any(String) });
    const receipt = Receipt.fromResponse(res);
    expect(receipt).toMatchObject({ method: "stellar", status: "success", reference: TX_HASH });
    expect(rpc.simulate).toHaveBeenCalledTimes(1);
    expect(rpc.send).toHaveBeenCalledTimes(1);
    expect(rpc.send.mock.calls[0]![0]).toBe(envelopeOf(credential).toXDR());
    expect(rpc.wait).toHaveBeenCalledWith(TX_HASH);
  });

  it("accepts an account-paid pull credential (the agent's G… as from) and verifies its signature", async () => {
    const rpc = fakeChargeRpc();
    const app = sellerApp(rpc);
    const { agent, credential } = await credentialFor(app, "agent");
    const res = await paid(app, credential);
    expect(res.status).toBe(200);
    expect(Receipt.fromResponse(res).reference).toBe(TX_HASH);
    expect(rpc.send).toHaveBeenCalledTimes(1);
  });

  it("rejects an account-paid credential whose auth-entry signature does not verify", async () => {
    const rpc = fakeChargeRpc();
    const app = sellerApp(rpc);
    const { agent, credential } = await credentialFor(app, "agent");
    const tx = envelopeOf(credential);
    const entry = (tx.operations[0] as Operation.InvokeHostFunction).auth![0]!;
    if (entry.credentials.type !== "sorobanCredentialsAddress") throw new Error("expected v1 address credentials");
    const signed = entry.credentials.address;
    // A well-formed signature by the right key over the wrong payload.
    const wrong = xdr.ScVal.scvVec([
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("public_key"), val: xdr.ScVal.scvBytes(agent.rawPublicKey()) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("signature"), val: xdr.ScVal.scvBytes(agent.sign(Buffer.alloc(32))) }),
      ]),
    ]);
    const tamperedEntry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: signed.address,
          nonce: signed.nonce,
          signatureExpirationLedger: signed.signatureExpirationLedger,
          signature: wrong,
        }),
      ),
      rootInvocation: entry.rootInvocation,
    });
    const forged = rebuild(tx, { auth: [tamperedEntry], signer: agent });
    const { detail, why } = await refusal(await paid(app, withEnvelope(credential, { transaction: forged })));
    expect(detail).toContain("no authorization entry authorizes the transfer");
    expect(why).toContain("signature does not match");
    expect(rpc.simulate).not.toHaveBeenCalled();
    expect(rpc.send).not.toHaveBeenCalled();
  });

  describe("a second auth entry next to the payer's own", () => {
    /** The card's envelope plus a copy of its auth entry in another authorizer's name. */
    async function withSecondEntry(address: string, signature = xdr.ScVal.scvVoid()) {
      const rpc = fakeChargeRpc();
      const app = sellerApp(rpc);
      const { agent, credential } = await credentialFor(app, "card");
      const tx = envelopeOf(credential);
      const own = (tx.operations[0] as Operation.InvokeHostFunction).auth![0]!;
      if (own.credentials.type !== "sorobanCredentialsAddress") throw new Error("expected v1 address credentials");
      const second = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({
            address: Address.fromString(address).toScAddress(),
            nonce: xdr.Int64.fromString("8"),
            signatureExpirationLedger: own.credentials.address.signatureExpirationLedger,
            signature,
          }),
        ),
        rootInvocation: own.rootInvocation,
      });
      const transaction = rebuild(tx, { auth: [own, second], signer: agent });
      return { rpc, res: await paid(app, withEnvelope(credential, { transaction })) };
    }

    it("rejects an unsigned entry of another account", async () => {
      const { rpc, res } = await withSecondEntry(Keypair.random().publicKey());
      const { detail, why } = await refusal(res);
      expect(detail).toContain("no authorization entry authorizes the transfer");
      expect(why).toContain("auth entry signature must be a vector of account signatures");
      expect(rpc.simulate).not.toHaveBeenCalled();
      expect(rpc.send).not.toHaveBeenCalled();
    });

    it("rejects an entry of a contract that is not the payer", async () => {
      const { rpc, res } = await withSecondEntry(StrKey.encodeContract(Buffer.alloc(32, 9)));
      const { detail, why } = await refusal(res);
      expect(detail).toContain("no authorization entry authorizes the transfer");
      expect(why).toContain("auth entry authorizer must be a Stellar account");
      expect(rpc.simulate).not.toHaveBeenCalled();
      expect(rpc.send).not.toHaveBeenCalled();
    });
  });

  it("rejects a DID that is not the transfer's from", async () => {
    const rpc = fakeChargeRpc();
    const app = sellerApp(rpc);
    const { credential } = await credentialFor(app, "card");
    const stranger = `did:pkh:stellar:testnet:${Keypair.random().publicKey()}`;
    const { detail, why } = await refusal(await paid(app, withEnvelope(credential, { source: stranger })));
    expect(detail).toContain("transaction is not the requested transfer");
    expect(why).toContain("not currency.transfer(from, payTo, amount)");
    expect(rpc.send).not.toHaveBeenCalled();
  });

  it("rejects a credential source that is not a Stellar DID on this network", async () => {
    const rpc = fakeChargeRpc();
    const app = sellerApp(rpc);
    const { credential } = await credentialFor(app, "card");
    for (const source of [
      `did:pkh:stellar:pubnet:${CARD}`,
      `did:pkh:eip155:1:0x0000000000000000000000000000000000000000`,
      `did:pkh:stellar:testnet:${StrKey.encodeMed25519PublicKey(Buffer.alloc(40))}`,
      `did:pkh:stellar:testnet:${CARD}:extra`,
    ]) {
      const { detail, why } = await refusal(await paid(app, withEnvelope(credential, { source })));
      expect(detail).toContain("credential source is not a Stellar DID on this network");
    }
    expect(rpc.send).not.toHaveBeenCalled();
  });

  it("rejects a transaction with two operations", async () => {
    const rpc = fakeChargeRpc();
    const app = sellerApp(rpc);
    const { agent, credential } = await credentialFor(app, "card");
    const twoOps = rebuild(envelopeOf(credential), {
      extraOps: [Operation.payment({ destination: PAY_TO, asset: Asset.native(), amount: "1" })],
      signer: agent,
    });
    const { detail, why } = await refusal(await paid(app, withEnvelope(credential, { transaction: twoOps })));
    expect(detail).toContain("transaction is not the requested transfer");
    expect(why).toContain("exactly one operation");
    expect(rpc.simulate).not.toHaveBeenCalled();
    expect(rpc.send).not.toHaveBeenCalled();
  });

  it("rejects a sponsored (all-zeros source) envelope", async () => {
    const rpc = fakeChargeRpc();
    const app = sellerApp(rpc);
    const { credential } = await credentialFor(app, "card");
    const sponsored = rebuild(envelopeOf(credential), { source: NULL_ACCOUNT });
    const { detail, why } = await refusal(await paid(app, withEnvelope(credential, { transaction: sponsored })));
    expect(detail).toContain("this seller does not sponsor fees");
    expect(rpc.send).not.toHaveBeenCalled();
  });

  it("rejects an expired auth entry", async () => {
    // The seller's ledger has moved past the entry's signatureExpirationLedger.
    const rpc = fakeChargeRpc({ latestLedger: async () => LATEST_LEDGER + 500 });
    const app = sellerApp(rpc);
    const { credential } = await credentialFor(app, "card");
    const { detail, why } = await refusal(await paid(app, credential));
    expect(detail).toContain("no authorization entry authorizes the transfer");
    expect(why).toMatch(/^auth entry expires at ledger \d+, outside \(1500, 1620\]$/);
    expect(rpc.simulate).not.toHaveBeenCalled();
    expect(rpc.send).not.toHaveBeenCalled();
  });

  it("turns a simulation failure into a 402 that keeps the host diagnostic", async () => {
    const rpc = fakeChargeRpc({ simulate: async () => ({ ok: false as const, error: cardRejection(3) }) });
    const app = sellerApp(rpc);
    const { credential } = await credentialFor(app, "card");
    const { detail, why } = await refusal(await paid(app, credential));
    expect(detail).toContain("simulation failed: HostError: Error(Auth, InvalidAction)");
    expect(detail).toContain(`"failed account authentication with error", ${CARD}, Error(Contract, #3)`);
    expect(rpc.send).not.toHaveBeenCalled();
  });

  it("refuses to settle the same credential twice", async () => {
    const rpc = fakeChargeRpc();
    const app = sellerApp(rpc);
    const { credential } = await credentialFor(app, "card");
    expect((await paid(app, credential)).status).toBe(200);
    expect((await paid(app, credential)).status).toBe(402);
    expect(rpc.send).toHaveBeenCalledTimes(1);
  });

  // The post-send messages below are matched by the client (packages/x402-client
  // src/pay.ts, OUTCOME_OPEN): "not confirmed" / "was not accepted" leave the
  // outcome open, "rejected by the network" spent nothing. Keep them exact.
  describe("after the envelope is handed to the network", () => {
    it("releases both claims when send throws, so a retry for the same challenge is broadcast", async () => {
      const send = vi.fn<ChargeRpc["send"]>();
      send.mockRejectedValueOnce(new Error("fetch failed"));
      send.mockResolvedValue({ status: "PENDING", hash: TX_HASH });
      const rpc = fakeChargeRpc({ send });
      const app = sellerApp(rpc);
      const { credential, again } = await credentialFor(app, "card");

      const { detail } = await refusal(await paid(app, credential));
      expect(detail).toBe("Payment verification failed: transaction was not accepted: fetch failed.");

      const retry = await paid(app, await again());
      expect(retry.status).toBe(200);
      expect(Receipt.fromResponse(retry).reference).toBe(TX_HASH);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("answers a network rejection (ERROR with a result code) with its own message and releases the claims", async () => {
      const send = vi.fn<ChargeRpc["send"]>();
      send.mockResolvedValueOnce({ status: "ERROR", code: "tx_bad_seq" });
      send.mockResolvedValue({ status: "PENDING", hash: TX_HASH });
      const rpc = fakeChargeRpc({ send });
      const app = sellerApp(rpc);
      const { credential } = await credentialFor(app, "card");

      const { detail } = await refusal(await paid(app, credential));
      expect(detail).toBe("Payment verification failed: transaction rejected by the network: tx_bad_seq.");
      expect(rpc.wait).not.toHaveBeenCalled();

      // Neither the challenge id nor the tx hash stayed claimed.
      expect((await paid(app, credential)).status).toBe(200);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("treats TRY_AGAIN_LATER as not accepted and releases the claims", async () => {
      const send = vi.fn<ChargeRpc["send"]>();
      send.mockResolvedValueOnce({ status: "TRY_AGAIN_LATER" });
      send.mockResolvedValue({ status: "PENDING", hash: TX_HASH });
      const rpc = fakeChargeRpc({ send });
      const app = sellerApp(rpc);
      const { credential } = await credentialFor(app, "card");

      const { detail } = await refusal(await paid(app, credential));
      expect(detail).toBe("Payment verification failed: transaction was not accepted: TRY_AGAIN_LATER.");
      expect((await paid(app, credential)).status).toBe(200);
    });

    it("keeps the claims on DUPLICATE: the envelope is already in flight", async () => {
      const send = vi.fn<ChargeRpc["send"]>();
      send.mockResolvedValueOnce({ status: "DUPLICATE" });
      const rpc = fakeChargeRpc({ send });
      const app = sellerApp(rpc);
      const { credential } = await credentialFor(app, "card");

      const { detail } = await refusal(await paid(app, credential));
      expect(detail).toBe("Payment verification failed: transaction was not accepted: DUPLICATE.");
      expect((await paid(app, credential)).status).toBe(402);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("keeps the claims once send returned PENDING, and names the hash when it is not confirmed", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        const rpc = fakeChargeRpc({ wait: async () => "NOT_FOUND" as const });
        const app = sellerApp(rpc);
        const { credential } = await credentialFor(app, "card");

        const pending = paid(app, credential);
        await vi.runAllTimersAsync();
        const { detail } = await refusal(await pending);
        expect(detail).toBe(`Payment verification failed: transaction not confirmed: ${TX_HASH}.`);
        expect(rpc.wait).toHaveBeenCalledTimes(30);

        expect((await paid(app, credential)).status).toBe(402);
        expect(rpc.send).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("reports an on-chain failure with the transaction hash", async () => {
    const rpc = fakeChargeRpc({ wait: async () => "FAILED" as const });
    const app = sellerApp(rpc);
    const { credential } = await credentialFor(app, "card");
    const { detail, why } = await refusal(await paid(app, credential));
    expect(detail).toContain(`transaction failed on-chain: ${TX_HASH}`);
  });
});
