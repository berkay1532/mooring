/**
 * POST /api/cards/:card/denials (spec §2.2): an agent reports a payment that was
 * denied. No account is involved — the body is a receipt signed by the agent
 * key, accepted only when that key is the card's current signer. Built from
 * injected deps; `lib/indexer/defaults.ts` does the production wiring.
 */
import { verifyReceipt, type Receipt } from "@mooring-live/x402-client";
import { StrKey } from "@stellar/stellar-sdk";

import { hasDatabase, type SqlClient } from "../indexer/db";
import { getCard } from "../indexer/store";
import type { Denial } from "../indexer/types";
import { insertDenial } from "./store";

/** How far a receipt's `ts` may be from the server clock. */
const MAX_SKEW_MS = 600_000;
/** The endpoint is unauthenticated until the signature check, so the body is capped. */
const MAX_BODY_BYTES = 8 * 1024;

export interface DenialsHandlerDeps {
  /** Resolved lazily so a missing DATABASE_URL yields 503, not a crash at import. */
  sql: () => SqlClient;
  /** The card's current agent signer, as a `G…` address. A cache must not answer with a signer other than `agent`. */
  readSigner: (card: string, agent: string) => Promise<string>;
  limiter: { take(key: string): boolean };
  /** Unix milliseconds. */
  now?: () => number;
  /** Called once for each newly stored denial, after the response. */
  onStored?: (denial: Denial) => Promise<void>;
  /** Runs work after the response; the route passes Next's `after`. */
  defer?: (fn: () => Promise<void>) => void;
  enabled?: () => boolean;
  log?: (message: string, extra?: unknown) => void;
}

type Ctx = { params: Promise<Record<string, string>> | Record<string, string> };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

/** A string Postgres can store (no NUL) of a sane length. */
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0");

/** The body as text, or null once it exceeds the cap (declared or actually read). */
async function readCapped(req: Request): Promise<string | null> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * A receipt rebuilt from its known fields, or null. Extra keys are dropped here,
 * so they never reach the signature's canonicalisation.
 */
function parseReceipt(body: unknown): Receipt | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const r = body as Record<string, unknown>;
  const ok =
    r.v === 1 &&
    // No ":" or newline: the id is part of the activity feed's cursor.
    typeof r.id === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(r.id) &&
    text(r.ts, 40) &&
    !Number.isNaN(Date.parse(r.ts)) &&
    (r.protocol === "x402" || r.protocol === "mpp") &&
    text(r.card, 69) &&
    text(r.agent, 69) &&
    text(r.payTo, 69) &&
    (StrKey.isValidEd25519PublicKey(r.payTo) || StrKey.isValidContract(r.payTo)) &&
    text(r.amount, 30) &&
    /^\d+$/.test(r.amount) &&
    text(r.asset, 69) &&
    StrKey.isValidContract(r.asset) &&
    text(r.network, 32) &&
    (r.url === undefined || text(r.url, 2048)) &&
    (r.reason === undefined || text(r.reason, 512)) &&
    (r.txHash === undefined || text(r.txHash, 128)) &&
    text(r.status, 16) &&
    text(r.sig, 128);
  if (!ok) return null;
  const { v, id, ts, protocol, card, agent, payTo, amount, asset, network, url, status, txHash, reason, sig } = body as Receipt;
  return {
    v,
    id,
    ts,
    protocol,
    card,
    agent,
    payTo,
    amount,
    asset,
    network,
    status,
    sig,
    ...(url === undefined ? {} : { url }),
    ...(txHash === undefined ? {} : { txHash }),
    ...(reason === undefined ? {} : { reason }),
  };
}

export function createDenialsHandler(deps: DenialsHandlerDeps) {
  const enabled = deps.enabled ?? hasDatabase;
  const now = deps.now ?? Date.now;
  const defer = deps.defer ?? ((fn: () => Promise<void>) => void fn());
  const log = deps.log ?? ((m: string, x?: unknown) => console.warn(m, x ?? ""));

  return async (req: Request, ctx: Ctx): Promise<Response> => {
    if (!enabled()) return json({ error: "no_database" }, 503);
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    if (!deps.limiter.take(ip)) return json({ error: "rate_limited" }, 429, { "retry-after": "60" });
    const card = (await ctx.params).card ?? "";
    if (!StrKey.isValidContract(card)) return json({ error: "invalid_card" }, 400);

    let body: unknown;
    try {
      const raw = await readCapped(req);
      if (raw === null) return json({ error: "too_large" }, 413);
      body = JSON.parse(raw);
    } catch {
      return json({ error: "malformed" }, 400);
    }
    const r = parseReceipt(body);
    if (!r) return json({ error: "malformed" }, 400);
    if (!verifyReceipt(r)) return json({ error: "bad_signature" }, 403);
    if (r.card !== card) return json({ error: "wrong_card" }, 403);
    if (r.status !== "denied") return json({ error: "malformed" }, 400);
    const ts = Date.parse(r.ts);
    if (Math.abs(now() - ts) > MAX_SKEW_MS) return json({ error: "stale" }, 422);

    const sql = deps.sql();
    // `denials.card` references `cards`: only indexed cards can have denials.
    if (!(await getCard(sql, card))) return json({ error: "unknown_card" }, 404);
    let signer: string;
    try {
      signer = await deps.readSigner(card, r.agent);
    } catch {
      return json({ error: "chain_unavailable" }, 503);
    }
    if (r.agent !== signer) return json({ error: "not_signer" }, 403);

    const denial: Denial = {
      id: r.id,
      card,
      ts: new Date(ts),
      payTo: r.payTo,
      url: r.url ?? null,
      amount: BigInt(r.amount),
      reason: r.reason ?? "unknown",
      agent: r.agent,
    };
    const stored = await insertDenial(sql, denial);
    const onStored = deps.onStored;
    if (stored && onStored) {
      defer(async () => {
        try {
          await onStored(denial);
        } catch (e) {
          log("denials: onStored failed", { card, error: e instanceof Error ? e.message : String(e) });
        }
      });
    }
    return json({ stored });
  };
}
