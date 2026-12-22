import { Account, BASE_FEE, Contract, Keypair, TransactionBuilder, scValToNative } from "@stellar/stellar-sdk";
import type { Transaction } from "@stellar/stellar-sdk";
import { Api, Server } from "@stellar/stellar-sdk/rpc";
import {
  CardPolicyDenied,
  buildCardTransfer,
  cardDenialFromEvents,
  explainDenial,
  precheck,
  readCardInfo,
  readMerchants,
  signCardAuthEntries,
  type DeniedMerchant,
  type Explanation,
  type NetworkConfig,
  type StellarNetwork,
} from "@mooring-live/x402-client";
import { parseUsdc } from "./create-args.js";

/**
 * Everything the preflight needs from the outside world. The RPC surface is
 * read-only on purpose: there is no way to submit a transaction through it.
 */
export interface PreflightDeps {
  rpc: {
    getHealth(): Promise<Api.GetHealthResponse>;
    getLatestLedger(): Promise<Api.GetLatestLedgerResponse>;
    getFeeStats(): Promise<Api.GetFeeStatsResponse>;
    simulateTransaction(tx: Transaction): Promise<Api.SimulateTransactionResponse>;
  };
  fetch: typeof fetch;
  readCardInfo: typeof readCardInfo;
  readMerchants: typeof readMerchants;
  buildCardTransfer: typeof buildCardTransfer;
  signCardAuthEntries: typeof signCardAuthEntries;
  /** Milliseconds since the epoch. */
  now: () => number;
}

export interface PreflightOptions {
  network: NetworkConfig;
  card?: string;
  merchant?: string;
  /** Decimal USDC. */
  amount?: string;
  /** Signs the card's auth entries for the enforcing simulation. */
  agent?: Keypair;
  facilitatorUrl: string;
  /** Sent to the network's own facilitator only, never to a custom one on another origin. */
  ozApiKey?: string;
}

export interface PreflightFlow {
  mode: "unsigned" | "enforcing" | "skipped";
  /** The local policy mirror's verdict; `null` when it would allow the payment. */
  precheck?: string | null;
  /** Stroops. */
  minResourceFee?: string;
  /** Who the transfer's auth entries have to be signed by. */
  signers?: string[];
  refusal?: Explanation;
  /**
   * Inclusion p50 + `minResourceFee`; enforcing mode only. An unsigned
   * simulation prices the auth nonce's rent at its maximum lifetime, so its
   * resource fee says little about a real payment's (measured on testnet
   * 2026-12-22 for one transfer: 1 038 322 stroops unsigned, 15 585 signed).
   */
  feeEstimateStroops?: string;
  feeEstimateXlm?: string;
  note?: string;
  /** The check itself failed (a refusal by the card is not an error). */
  error?: string;
}

export interface PreflightReport {
  network: StellarNetwork;
  chain: {
    ok: boolean;
    latestLedger?: number;
    protocolVersion?: string;
    /** Soroban inclusion fee percentiles, in stroops. */
    inclusionFee?: { p50: string; p90: string; max: string };
    error?: string;
  };
  asset: { address: string; name?: string; symbol?: string; decimals?: number; ok: boolean; error?: string };
  facilitator: {
    url: string;
    ok: boolean;
    reachable: boolean;
    /** HTTP status; `null` when there was no response. */
    status: number | null;
    kinds?: string[];
    latencyMs: number;
    note?: string;
  };
  flow?: PreflightFlow;
  /** Options that had no effect. */
  warnings?: string[];
  /** False only when an attempted section failed. */
  ok: boolean;
}

/** Ledgers the signed auth entry stays valid: long enough to simulate it, about a minute. */
const AUTH_LEDGERS = 12;
const FACILITATOR_TIMEOUT_MS = 10_000;
const ERROR_MAX = 300;

const UNSIGNED_NOTE =
  "unsigned simulation: no fee estimate — unsigned simulations include nonce rent and ask for about " +
  "1 000 000 stroops; compare only the enforcing figure (set AGENT_SECRET or --agent-secret-env)";
const NO_CARD_WARNING = "--merchant and --amount do nothing without --card: no payment was checked";
const KEY_NOT_SENT_NOTE = "custom facilitator: API key not sent";
const PUBNET_NO_CARD_NOTE =
  "no Mooring card on pubnet (factory not deployed); flow check skipped. " +
  "For comparison, card-paid transfers measured on testnet cost 33 926 stroops (1 merchant) " +
  "and 49 380 stroops (full 32-merchant allowlist).";

/** The dependencies over a real network. */
export function realPreflightDeps(net: NetworkConfig): PreflightDeps {
  const server = new Server(net.rpcUrl, { allowHttp: net.network === "stellar:testnet" });
  return {
    rpc: {
      getHealth: () => server.getHealth(),
      getLatestLedger: () => server.getLatestLedger(),
      getFeeStats: () => server.getFeeStats(),
      simulateTransaction: (tx) => server.simulateTransaction(tx),
    },
    fetch: (input, init) => fetch(input, init),
    readCardInfo,
    readMerchants,
    buildCardTransfer,
    signCardAuthEntries,
    now: () => Date.now(),
  };
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * One line of an error, without the RPC URL (a provider's URL usually carries
 * its API key) and without `secret`; both go before the text is cut.
 */
function errorLine(err: unknown, net: NetworkConfig, secret?: string): string {
  let text = messageOf(err).split(net.rpcUrl).join("<rpc>");
  if (secret) text = text.split(secret).join("[api key]");
  const secretPart = net.rpcUrl.replace(/^\w+:\/\/[^/?#]*/, "");
  if (secretPart.length > 1) text = text.split(secretPart).join("<rpc path>");
  return text.split("\n")[0]!.trim().slice(0, ERROR_MAX) || "unknown error";
}

async function checkChain({ network }: PreflightOptions, { rpc }: PreflightDeps): Promise<PreflightReport["chain"]> {
  try {
    const [health, ledger, fees] = await Promise.all([rpc.getHealth(), rpc.getLatestLedger(), rpc.getFeeStats()]);
    const { p50, p90, max } = fees.sorobanInclusionFee;
    const healthy = health.status === "healthy";
    return {
      ok: healthy,
      latestLedger: ledger.sequence,
      protocolVersion: String(ledger.protocolVersion),
      inclusionFee: { p50, p90, max },
      ...(healthy ? {} : { error: `RPC health: ${String(health.status)}` }),
    };
  } catch (err) {
    return { ok: false, error: errorLine(err, network) };
  }
}

/** Reads one of the token's no-argument views by simulating it from a throwaway account. */
async function readToken(method: string, net: NetworkConfig, deps: PreflightDeps): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "0"), {
    fee: BASE_FEE,
    networkPassphrase: net.passphrase,
  })
    .addOperation(new Contract(net.usdc).call(method))
    .setTimeout(60)
    .build();
  const sim = await deps.rpc.simulateTransaction(tx);
  if (Api.isSimulationError(sim)) throw new Error(`${method}(): ${sim.error}`);
  if (!Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`${method}(): the simulation returned no value`);
  return scValToNative(sim.result.retval);
}

async function checkAsset({ network }: PreflightOptions, deps: PreflightDeps): Promise<PreflightReport["asset"]> {
  const address = network.usdc;
  try {
    const [name, symbol, decimals] = await Promise.all([
      readToken("name", network, deps),
      readToken("symbol", network, deps),
      readToken("decimals", network, deps),
    ]);
    return { address, name: String(name), symbol: String(symbol), decimals: Number(decimals), ok: true };
  } catch (err) {
    return { address, ok: false, error: errorLine(err, network) };
  }
}

/** The payment kinds a `/supported` body lists for `network`; empty for any other shape. */
function kindsFor(body: unknown, network: StellarNetwork): string[] {
  const kinds = (body as { kinds?: unknown } | null)?.kinds;
  if (!Array.isArray(kinds)) return [];
  return (kinds as ({ x402Version?: unknown; scheme?: unknown; network?: unknown } | null)[])
    .filter((k) => k?.network === network && typeof k.scheme === "string")
    .map((k) => `${String(k!.scheme)}${k!.x402Version === undefined ? "" : ` (x402 v${String(k!.x402Version)})`}`);
}

/** Whether `url` is on the origin the API key belongs to. */
function takesApiKey(url: string, network: NetworkConfig): boolean {
  return URL.canParse(url) && new URL(url).origin === new URL(network.facilitatorUrl).origin;
}

async function checkFacilitator(opts: PreflightOptions, deps: PreflightDeps): Promise<PreflightReport["facilitator"]> {
  const { facilitatorUrl: url, network } = opts;
  const ozApiKey = takesApiKey(url, network) ? opts.ozApiKey : undefined;
  const withheld = opts.ozApiKey !== undefined && ozApiKey === undefined;
  /** The note, with the API key taken out of it: an error may quote the request's headers. */
  const note = (text?: string): { note?: string } => {
    const parts = [text, withheld ? KEY_NOT_SENT_NOTE : undefined].filter((t) => t !== undefined).join("; ");
    return parts ? { note: opts.ozApiKey ? parts.replaceAll(opts.ozApiKey, "[api key]") : parts } : {};
  };
  const started = deps.now();
  try {
    const res = await deps.fetch(`${url.replace(/\/+$/, "")}/supported`, {
      headers: ozApiKey ? { Authorization: `Bearer ${ozApiKey}` } : {},
      signal: AbortSignal.timeout(FACILITATOR_TIMEOUT_MS),
    });
    const seen = { url, reachable: true, status: res.status, latencyMs: deps.now() - started };
    if (res.status === 401) {
      return { ...seen, ok: true, ...note(ozApiKey ? "API key required (the configured key was not accepted)" : "API key required") };
    }
    if (!res.ok) return { ...seen, ok: false, ...note(`HTTP ${res.status}`) };
    const kinds = kindsFor(await res.json().catch(() => null), network.network);
    return { ...seen, ok: true, kinds, ...note(kinds.length ? undefined : `no kinds listed for ${network.network}`) };
  } catch (err) {
    return { url, ok: false, reachable: false, status: null, latencyMs: deps.now() - started, ...note(errorLine(err, network, opts.ozApiKey)) };
  }
}

/** Stroops to XLM, always with 7 decimals. */
function toXlm(stroops: bigint): string {
  const digits = stroops.toString().padStart(8, "0");
  return `${digits.slice(0, -7)}.${digits.slice(-7)}`;
}

/**
 * The card's own refusal in a failed simulation, or `null` when something else
 * failed. The host names the card and its error in a diagnostic event; whether
 * the error text repeats that event log depends on the RPC version.
 */
function cardRefusal(
  sim: Api.SimulateTransactionErrorResponse,
  card: string,
  merchant: DeniedMerchant,
): Explanation | null {
  const denial = cardDenialFromEvents(sim.events ?? [], card);
  const refusal = denial
    ? explainDenial(new CardPolicyDenied(denial.reason, "simulate", { contractError: denial.code, card, merchant }))
    : explainDenial(new Error(sim.error));
  return refusal.code === "unknown" ? null : refusal;
}

/**
 * The card's payment, up to but never including submission: read the card,
 * mirror its policy, build and simulate the transfer and, with the agent key,
 * sign it and simulate again so that `__check_auth` runs.
 */
async function checkFlow(
  opts: PreflightOptions & { card: string },
  chain: PreflightReport["chain"],
  deps: PreflightDeps,
): Promise<PreflightFlow> {
  const { network: net, card, merchant, amount, agent } = opts;
  const flow: PreflightFlow = { mode: agent ? "enforcing" : "unsigned" };
  try {
    const [info, merchants] = await Promise.all([
      deps.readCardInfo(net.rpcUrl, net.passphrase, card),
      deps.readMerchants(net.rpcUrl, net.passphrase, card),
    ]);
    if (merchant === undefined || amount === undefined) {
      return { mode: "skipped", note: "the card was read; pass --merchant and --amount to simulate a payment" };
    }
    const units = parseUsdc(amount);
    flow.precheck = precheck(
      info,
      merchants,
      { payTo: merchant, amount: units.toString(), asset: net.usdc },
      Math.floor(deps.now() / 1000),
    );

    let tx: Awaited<ReturnType<typeof buildCardTransfer>>;
    try {
      tx = await deps.buildCardTransfer({
        asset: net.usdc,
        from: card,
        to: merchant,
        amount: units,
        rpcUrl: net.rpcUrl,
        passphrase: net.passphrase,
      });
    } catch (err) {
      // The token itself refuses a transfer the card cannot cover, before any auth runs.
      const code = info.token !== net.usdc ? "wrong_token" : units > info.balance ? "insufficient_balance" : undefined;
      if (!code || !messageOf(err).startsWith("Stellar simulation failed")) throw err;
      flow.refusal = explainDenial({ code, card });
      flow.note = "the token refused the transfer before the card was asked to authorize it; no fee was measured";
      return flow;
    }

    flow.signers = tx.needsNonInvokerSigningBy();
    if (flow.signers.length !== 1 || flow.signers[0] !== card) {
      throw new Error(`expected the card as the only signer, got [${flow.signers.join(", ")}]`);
    }

    let sim = tx.simulation;
    if (agent) {
      const ledger = chain.latestLedger ?? (await deps.rpc.getLatestLedger()).sequence;
      await deps.signCardAuthEntries(tx, card, agent, ledger + AUTH_LEDGERS);
      sim = await deps.rpc.simulateTransaction(tx.built!);
    } else {
      flow.note = UNSIGNED_NOTE;
    }
    if (sim && Api.isSimulationError(sim)) {
      const refusal = cardRefusal(sim, card, { payTo: merchant, amount: units.toString(), network: net.network });
      if (!refusal) throw new Error(`Stellar simulation failed: ${sim.error}`);
      flow.refusal = refusal;
      flow.note = "the card refused the payment, so no fee was measured";
      return flow;
    }
    if (!sim || !Api.isSimulationSuccess(sim)) throw new Error("the simulation returned no result");
    if (Api.isSimulationRestore(sim)) throw new Error("the simulation requires a ledger entry restore");

    flow.minResourceFee = sim.minResourceFee;
    if (agent && chain.inclusionFee) {
      const total = BigInt(chain.inclusionFee.p50) + BigInt(sim.minResourceFee);
      flow.feeEstimateStroops = total.toString();
      flow.feeEstimateXlm = toXlm(total);
    }
    return flow;
  } catch (err) {
    flow.error = errorLine(err, net);
    return flow;
  }
}

/** Checks a network, and optionally one card's payment on it, by reads and simulations only. */
export async function runPreflight(opts: PreflightOptions, deps: PreflightDeps): Promise<PreflightReport> {
  const [chain, asset, facilitator] = await Promise.all([
    checkChain(opts, deps),
    checkAsset(opts, deps),
    checkFacilitator(opts, deps),
  ]);
  let flow: PreflightFlow | undefined;
  if (opts.card !== undefined) flow = await checkFlow({ ...opts, card: opts.card }, chain, deps);
  else if (opts.network.network === "stellar:pubnet") flow = { mode: "skipped", note: PUBNET_NO_CARD_NOTE };
  return {
    network: opts.network.network,
    chain,
    asset,
    facilitator,
    ...(flow ? { flow } : {}),
    ...(opts.card === undefined && (opts.merchant !== undefined || opts.amount !== undefined)
      ? { warnings: [NO_CARD_WARNING] }
      : {}),
    ok: chain.ok && asset.ok && facilitator.ok && !flow?.error,
  };
}

const MODE_LABEL: Record<PreflightFlow["mode"], string> = {
  unsigned: "unsigned",
  enforcing: "enforcing",
  skipped: "skipped",
};

/** The report as short Markdown. */
export function renderPreflight(report: PreflightReport): string {
  const { chain, asset, facilitator, flow } = report;
  const lines: string[] = [`# Mooring preflight — ${report.network}`, "", "Simulation only: nothing was submitted."];
  const section = (title: string, items: (string | false | undefined)[]) => {
    lines.push("", `## ${title}`, "", ...items.filter((i) => typeof i === "string").map((i) => `- ${i}`));
  };

  section("Chain", [
    chain.latestLedger !== undefined && `Latest ledger: ${chain.latestLedger} (protocol ${chain.protocolVersion})`,
    chain.inclusionFee &&
      `Soroban inclusion fee: p50 ${chain.inclusionFee.p50}, p90 ${chain.inclusionFee.p90}, max ${chain.inclusionFee.max} stroops`,
    chain.error !== undefined && `Failed: ${chain.error}`,
  ]);
  section("Asset", [
    `USDC contract: ${asset.address}`,
    asset.ok && `Name: ${asset.name}, symbol: ${asset.symbol}, decimals: ${asset.decimals}`,
    asset.error !== undefined && `Failed: ${asset.error}`,
  ]);
  section("Facilitator", [
    `URL: ${facilitator.url}`,
    facilitator.reachable ? `Reachable: HTTP ${facilitator.status} in ${facilitator.latencyMs} ms` : "Not reachable",
    facilitator.kinds?.length ? `Kinds: ${facilitator.kinds.join(", ")}` : undefined,
    facilitator.note !== undefined && `${facilitator.ok ? "Note" : "Failed"}: ${facilitator.note}`,
  ]);
  if (flow) {
    section(`Flow (${MODE_LABEL[flow.mode]})`, [
      flow.precheck !== undefined && `Local policy check: ${flow.precheck ?? "allowed"}`,
      flow.signers && `Auth entry signers: ${flow.signers.join(", ")}`,
      flow.refusal && `Refused: ${flow.refusal.title} [${flow.refusal.code}]`,
      flow.refusal && `Cause: ${flow.refusal.cause}`,
      flow.refusal && `Next: ${flow.refusal.fix}`,
      flow.refusal?.fixUrl !== undefined && `Allow it: ${flow.refusal.fixUrl}`,
      flow.minResourceFee !== undefined && `Resource fee: ${flow.minResourceFee} stroops`,
      flow.feeEstimateStroops !== undefined &&
        `Fee estimate (inclusion p50 + resource fee): ${flow.feeEstimateStroops} stroops (${flow.feeEstimateXlm} XLM)`,
      flow.note !== undefined && `Note: ${flow.note}`,
      flow.error !== undefined && `Failed: ${flow.error}`,
    ]);
  }
  if (report.warnings) section("Warnings", report.warnings);
  lines.push("", `Result: ${report.ok ? "ok" : "failed"}`);
  return lines.join("\n");
}
