/**
 * SEP-10-style ownership proof (spec §2.3): a transaction the owner can sign
 * but that can never be submitted (sequence 0). The server keeps no state —
 * the nonce in its one `manageData` op is authenticated with an HMAC that binds
 * it to the owner and the expiry. Server-only.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { Account, Keypair, Memo, Operation, StrKey, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";

const OP_NAME = "mooring auth";
const TTL_SECONDS = 300;

export type ChallengeError =
  | "bad_source"
  | "bad_sequence"
  | "bad_op"
  | "bad_nonce"
  | "expired"
  | "bad_signature"
  | "malformed";

function mac(secret: string, owner: string, nonce: Buffer, maxTime: string): Buffer {
  return createHmac("sha256", secret).update(`${owner}|${nonce.toString("hex")}|${maxTime}`).digest();
}

/** `now` is in unix seconds. */
export function buildChallenge(opts: { owner: string; secret: string; networkPassphrase: string; now: number }): {
  xdr: string;
  expiresAt: string;
} {
  const { owner, secret, networkPassphrase, now } = opts;
  const maxTime = now + TTL_SECONDS;
  const nonce = randomBytes(32);
  // The builder increments the account's sequence, so "-1" yields sequence 0.
  const tx = new TransactionBuilder(new Account(owner, "-1"), {
    fee: "100",
    networkPassphrase,
    timebounds: { minTime: now, maxTime },
    memo: Memo.text("mooring.live"),
  })
    .addOperation(
      Operation.manageData({
        name: OP_NAME,
        value: Buffer.concat([nonce, mac(secret, owner, nonce, String(maxTime))]),
        source: owner,
      }),
    )
    .build();
  return { xdr: tx.toXDR(), expiresAt: new Date(maxTime * 1000).toISOString() };
}

function parse(xdr: string, networkPassphrase: string): Transaction | null {
  try {
    const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
    return tx instanceof Transaction ? tx : null;
  } catch {
    return null;
  }
}

/**
 * Checks a returned challenge. `bad_signature` is deliberately the last check:
 * `allowUnsignedFor` (the mock wallet, which cannot sign) waives only that one,
 * for that one account, and only when the envelope carries no signature at all.
 */
export function verifyChallenge(opts: {
  xdr: string;
  secret: string;
  networkPassphrase: string;
  now: number;
  allowUnsignedFor?: string;
}): { owner: string } | { error: ChallengeError } {
  const tx = parse(opts.xdr, opts.networkPassphrase);
  if (!tx) return { error: "malformed" };

  const owner = tx.source;
  const op = tx.operations[0];
  if (!StrKey.isValidEd25519PublicKey(owner) || (op?.source !== undefined && op.source !== owner)) {
    return { error: "bad_source" };
  }
  if (tx.sequence !== "0") return { error: "bad_sequence" };
  if (
    tx.operations.length !== 1 ||
    op?.type !== "manageData" ||
    op.source !== owner ||
    op.name !== OP_NAME ||
    op.value?.length !== 64
  ) {
    return { error: "bad_op" };
  }
  const value = Buffer.from(op.value);
  const maxTime = tx.timeBounds?.maxTime ?? "0";
  if (!timingSafeEqual(value.subarray(32), mac(opts.secret, owner, value.subarray(0, 32), maxTime))) {
    return { error: "bad_nonce" };
  }
  if (opts.now > Number(maxTime)) return { error: "expired" };

  if (tx.signatures.length === 0 && opts.allowUnsignedFor === owner) return { owner };
  const key = Keypair.fromPublicKey(owner);
  const hash = tx.hash();
  if (!tx.signatures.some((s) => key.verify(hash, s.signature))) return { error: "bad_signature" };
  return { owner };
}
