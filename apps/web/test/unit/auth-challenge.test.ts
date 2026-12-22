// @vitest-environment node
import { Account, Keypair, Memo, Networks, Operation, TransactionBuilder, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { buildChallenge, verifyChallenge } from "../../lib/auth/challenge";
import { issueSession, readSession, requireOwner, SESSION_COOKIE } from "../../lib/auth/session";

const PASS = "Test SDF Network ; September 2015";
const SECRET = "s".repeat(32);
const NOW = 1_800_000_000;
const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5));
const other = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6));

const build = () => buildChallenge({ owner: owner.publicKey(), secret: SECRET, networkPassphrase: PASS, now: NOW });
const parse = (x: string) => TransactionBuilder.fromXDR(x, PASS) as Transaction;
const verify = (x: string, now = NOW + 1, secret = SECRET) => verifyChallenge({ xdr: x, secret, networkPassphrase: PASS, now });

function signed(x: string, by: Keypair = owner): string {
  const tx = parse(x);
  tx.sign(by);
  return tx.toXDR();
}

/** Rebuilds the challenge with one field changed, then signs it. */
function forge(o: { source?: Keypair; sequence?: string; value?: Uint8Array; extraOp?: boolean; name?: string }): string {
  const original = parse(build().xdr);
  const op = original.operations[0] as { name: string; value: Uint8Array };
  const source = o.source ?? owner;
  const manage = () =>
    Operation.manageData({ name: o.name ?? op.name, value: Buffer.from(o.value ?? op.value), source: source.publicKey() });
  const b = new TransactionBuilder(new Account(source.publicKey(), o.sequence ?? "-1"), {
    fee: "100",
    networkPassphrase: PASS,
    timebounds: { minTime: NOW, maxTime: NOW + 300 },
    memo: Memo.text("mooring.live"),
  }).addOperation(manage() as xdr.Operation);
  if (o.extraOp) b.addOperation(manage() as xdr.Operation);
  const tx = b.build();
  tx.sign(source);
  return tx.toXDR();
}

describe("auth/challenge", () => {
  it("builds a never-submittable transaction", () => {
    const c = build();
    const tx = parse(c.xdr);
    expect(tx.source).toBe(owner.publicKey());
    expect(tx.sequence).toBe("0");
    expect(tx.fee).toBe("100");
    expect(tx.timeBounds).toEqual({ minTime: String(NOW), maxTime: String(NOW + 300) });
    expect(Buffer.from(tx.memo.value as Uint8Array).toString()).toBe("mooring.live");
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0]).toMatchObject({ type: "manageData", name: "mooring auth", source: owner.publicKey() });
    expect((tx.operations[0] as { value: Uint8Array }).value).toHaveLength(64);
    expect(tx.signatures).toHaveLength(0);
    expect(c.expiresAt).toBe(new Date((NOW + 300) * 1000).toISOString());
  });

  it("uses a fresh nonce every time", () => {
    expect(build().xdr).not.toBe(build().xdr);
  });

  it("accepts the challenge signed by the owner", () => {
    expect(verify(signed(build().xdr))).toEqual({ owner: owner.publicKey() });
  });

  it("accepts any one valid signature among several", () => {
    expect(verify(signed(signed(build().xdr, other)))).toEqual({ owner: owner.publicKey() });
  });

  it("rejects a challenge signed for another network", () => {
    const tx = TransactionBuilder.fromXDR(build().xdr, Networks.PUBLIC) as Transaction;
    tx.sign(owner);
    expect(verify(tx.toXDR())).toEqual({ error: "bad_signature" });
  });

  it("rejects a transaction source that differs from the operation source", () => {
    const tx = parse(build().xdr);
    const b = new TransactionBuilder(new Account(other.publicKey(), "-1"), {
      fee: "100",
      networkPassphrase: PASS,
      timebounds: { minTime: NOW, maxTime: NOW + 300 },
    }).addOperation(
      Operation.manageData({
        name: "mooring auth",
        value: Buffer.from((tx.operations[0] as { value: Uint8Array }).value),
        source: owner.publicKey(),
      }),
    );
    const moved = b.build();
    moved.sign(other);
    expect(verify(moved.toXDR())).toEqual({ error: "bad_source" });
  });

  it("rejects a challenge re-issued under another account", () => {
    expect(verify(forge({ source: other }))).toEqual({ error: "bad_nonce" });
  });

  it("rejects a sequence other than 0", () => {
    expect(verify(forge({ sequence: "0" }))).toEqual({ error: "bad_sequence" });
  });

  it("rejects an extra operation or another data name", () => {
    expect(verify(forge({ extraOp: true }))).toEqual({ error: "bad_op" });
    expect(verify(forge({ name: "other" }))).toEqual({ error: "bad_op" });
    expect(verify(forge({ value: Buffer.alloc(32, 1) }))).toEqual({ error: "bad_op" });
  });

  it("rejects a tampered nonce byte or another server secret", () => {
    const value = Buffer.from((parse(build().xdr).operations[0] as { value: Uint8Array }).value);
    value[0]! ^= 1;
    expect(verify(forge({ value }))).toEqual({ error: "bad_nonce" });
    expect(verify(signed(build().xdr), NOW + 1, "t".repeat(32))).toEqual({ error: "bad_nonce" });
  });

  it("expires after maxTime", () => {
    expect(verify(signed(build().xdr), NOW + 300)).toEqual({ owner: owner.publicKey() });
    expect(verify(signed(build().xdr), NOW + 301)).toEqual({ error: "expired" });
  });

  it("rejects an unsigned or wrongly signed challenge", () => {
    expect(verify(build().xdr)).toEqual({ error: "bad_signature" });
    expect(verify(signed(build().xdr, other))).toEqual({ error: "bad_signature" });
  });

  it("allows an unsigned challenge only for the named account", () => {
    const base = { secret: SECRET, networkPassphrase: PASS, now: NOW };
    const x = build().xdr;
    expect(verifyChallenge({ ...base, xdr: x, allowUnsignedFor: owner.publicKey() })).toEqual({ owner: owner.publicKey() });
    expect(verifyChallenge({ ...base, xdr: x, allowUnsignedFor: other.publicKey() })).toEqual({ error: "bad_signature" });
    expect(verifyChallenge({ ...base, xdr: signed(x, other), allowUnsignedFor: owner.publicKey() })).toEqual({
      error: "bad_signature",
    });
  });

  it("reports garbage as malformed", () => {
    expect(verify("not xdr")).toEqual({ error: "malformed" });
    expect(verify("")).toEqual({ error: "malformed" });
  });
});

describe("auth/session", () => {
  const G = owner.publicKey();

  it("round-trips", () => {
    expect(readSession(issueSession(G, SECRET, NOW), SECRET, NOW + 10)).toEqual({ owner: G });
  });

  it("rejects tampered, foreign and malformed tokens", () => {
    const token = issueSession(G, SECRET, NOW);
    const [body, mac] = token.split(".") as [string, string];
    const forged = Buffer.from(JSON.stringify({ owner: other.publicKey(), exp: NOW + 86_400 })).toString("base64url");
    expect(readSession(`${forged}.${mac}`, SECRET, NOW)).toBeNull();
    expect(readSession(`${body}.${mac.slice(0, -2)}`, SECRET, NOW)).toBeNull();
    expect(readSession(token, "t".repeat(32), NOW)).toBeNull();
    expect(readSession(body, SECRET, NOW)).toBeNull();
    expect(readSession(`${token}.x`, SECRET, NOW)).toBeNull();
    expect(readSession("", SECRET, NOW)).toBeNull();
    expect(readSession(null, SECRET, NOW)).toBeNull();
  });

  it("expires after 24 hours", () => {
    const token = issueSession(G, SECRET, NOW);
    expect(readSession(token, SECRET, NOW + 86_399)).toEqual({ owner: G });
    expect(readSession(token, SECRET, NOW + 86_400)).toBeNull();
  });

  it("requireOwner reads the cookie header and needs a usable secret", () => {
    const token = issueSession(G, SECRET, NOW);
    const req = (cookie?: string) => new Request("https://app.local/x", { headers: cookie ? { cookie } : {} });
    expect(requireOwner(req(`a=1; ${SESSION_COOKIE}=${token}; b=2`), SECRET, NOW)).toEqual({ owner: G });
    expect(requireOwner(req(`x${SESSION_COOKIE}=${token}`), SECRET, NOW)).toBeNull();
    expect(requireOwner(req(), SECRET, NOW)).toBeNull();
    expect(requireOwner(req(`${SESSION_COOKIE}=${token}`), undefined, NOW)).toBeNull();
    expect(requireOwner(req(`${SESSION_COOKIE}=${issueSession(G, "short", NOW)}`), "short", NOW)).toBeNull();
  });
});
