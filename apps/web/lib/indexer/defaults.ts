/** Production wiring for the indexer handlers — kept out of the route files so they stay one-liners. */
import { StrKey } from "@stellar/stellar-sdk";
import { after } from "next/server";

import { createDenialsHandler, type DenialsHandlerDeps } from "../alerts/denials";
import { DELIVERY_BUDGET_MS, runDenialAlert, runPaymentAlerts, type AlertDeps } from "../alerts/run";
import { createSignerCache } from "../alerts/signer-cache";
import { createGuardedFetch } from "../alerts/webhook";
import { requireOwner } from "../auth/session";
import { config } from "../config";
import { createRateLimiter } from "../merchants/ratelimit";
import { lookup as dnsLookup } from "node:dns/promises";

import { closePinned, pinnedDispatcher, pinnedFetch } from "../merchants/pinned";
import { resolveMerchant } from "../merchants/resolve";
import { readContractWasmHash } from "../chain/verify";
import { readInfo } from "../chain/card";
import { getRpcServer } from "../chain/rpc";
import { getSql, hasDatabase } from "./db";
import { createIndexerHandlers, type IndexerHandlerDeps, type IndexerHandlers } from "./handlers";
import { jsonRpc } from "./rpc";

let memo: IndexerHandlers | null = null;

export const lookupAll = async (host: string) => (await dnsLookup(host, { all: true })).map((a) => a.address);
const logWarn = (m: string, x?: unknown) => console.warn(m, x ?? "");

/** Alert delivery wiring. Webhook URLs are owner-supplied, so they go through the SSRF guard on every send. */
export function alertSendDeps(): Pick<AlertDeps, "fetch" | "webhookFetch" | "resendApiKey" | "from" | "appUrl"> {
  return {
    fetch,
    webhookFetch: createGuardedFetch({
      allowLocal: process.env.MOORING_RESOLVER_ALLOW_LOCAL === "1",
      lookup: lookupAll,
      fetch: pinnedFetch,
      dispatcherFor: pinnedDispatcher,
      closeDispatcher: closePinned,
    }),
    resendApiKey: process.env.RESEND_API_KEY || undefined,
    from: process.env.ALERT_FROM_EMAIL || "Mooring <alerts@mooring.live>",
    appUrl: process.env.NEXT_PUBLIC_APP_URL || "https://app.mooring.live",
  };
}

function alertDeps(): AlertDeps {
  return { sql: getSql(), readInfo, ...alertSendDeps(), log: logWarn };
}

const readLabel = async (card: string) => (await readInfo(card)).label || null;

/** Owner and label are read only from a contract that runs the Mooring card code. */
export const readCard: IndexerHandlerDeps["readCard"] = async (card) => {
  const wasmHash = await readContractWasmHash(getRpcServer(), card);
  if (wasmHash !== config.cardWasmHash) return { wasmHash: wasmHash ?? "", owner: null };
  const info = await readInfo(card);
  return { wasmHash, owner: info.owner, label: info.label || null };
};

/** Per server instance; a mismatch re-reads the chain, so a rotation indexed elsewhere is seen too. */
const signers = createSignerCache({
  read: async (card) => StrKey.encodeEd25519PublicKey((await readInfo(card)).signer),
});

/**
 * Whether this build may use the indexer database. A build that fell back to
 * testnet (`config.networkWarning`) was configured for another network, and so
 * was its database: it is off then, as with `MOORING_INDEXER_DISABLED=1`, and
 * never writes testnet events there.
 */
export const indexerEnabled = (): boolean => hasDatabase() && !config.networkWarning;

export function indexerHandlers(): IndexerHandlers {
  if (memo) return memo;
  memo = createIndexerHandlers({
    sql: getSql,
    enabled: indexerEnabled,
    // Request-scoped by Next, so this one wiring serves every route that reads.
    defer: (fn) => after(fn),
    tick: {
      rpc: jsonRpc(config.rpcUrl),
      factory: config.factory,
      usdc: config.usdc,
      readLabel,
      onPayments: (payments) => runPaymentAlerts(alertDeps(), payments, Date.now() + DELIVERY_BUDGET_MS),
      onSignerChanged: signers.invalidate,
      log: logWarn,
    },
    limiter: createRateLimiter({ limit: 120, windowMs: 60_000 }),
    resolve: (url) =>
      resolveMerchant(url, {
        fetch: pinnedFetch,
        lookup: lookupAll,
        network: config.network,
        asset: config.usdc,
        allowLocal: process.env.MOORING_RESOLVER_ALLOW_LOCAL === "1",
        userAgent: "mooring-indexer/1.0 (+https://mooring.live)",
        dispatcherFor: pinnedDispatcher,
        closeDispatcher: closePinned,
      }),
    readCard,
    cardWasmHash: config.cardWasmHash,
    network: config.network,
    backfill: {
      readLabel,
      async fetchJson(u) {
        const res = await fetch(u, { headers: { accept: "application/json" } });
        if (!res.ok) throw new Error(`${u}: HTTP ${res.status}`);
        return res.json();
      },
      log: (m, x) => console.warn(m, x ?? ""),
    },
    cronSecret: process.env.CRON_SECRET,
    sessionOwner: (req) => requireOwner(req, process.env.MOORING_AUTH_SECRET, Math.floor(Date.now() / 1000))?.owner ?? null,
  });
  return memo;
}

let denials: ReturnType<typeof createDenialsHandler> | null = null;

export function denialsHandler(defer: DenialsHandlerDeps["defer"]): ReturnType<typeof createDenialsHandler> {
  denials ??= createDenialsHandler({
    sql: getSql,
    enabled: indexerEnabled,
    readSigner: signers.get,
    limiter: createRateLimiter({ limit: 60, windowMs: 60_000 }),
    defer,
    onStored: (denial) => runDenialAlert(alertDeps(), denial),
  });
  return denials;
}
