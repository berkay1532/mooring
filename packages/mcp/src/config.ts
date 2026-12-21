import os from "node:os";
import path from "node:path";
import { DEFAULT_APP_URL, parseGuardConfig, type GuardCaps, type StellarNetwork } from "@mooring-live/x402-client";
import { loadGuardConfig } from "@mooring-live/x402-client/node";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

/** The daily cap in USDC when neither the environment nor `mooring.guard.json` sets one. */
const DEFAULT_DAILY_CAP = "1";

export type McpConfig = {
  card: string;
  agentSecret?: string;
  network: StellarNetwork;
  rpcUrl?: string;
  /** No trailing slash. */
  appUrl: string;
  stateDir: string;
  /** Local guard caps in base units. */
  caps: GuardCaps;
  reportDenials: boolean;
  allowPubnet: boolean;
};

/**
 * The server's configuration from the environment the MCP host passes.
 * Throws an `Error` with a one-line message that never holds the agent secret;
 * the pubnet refusals start with their code, so `explainDenial` knows them.
 */
export function configFromEnv(
  env: Record<string, string | undefined>,
  home: string = os.homedir(),
  cwd: string = process.cwd(),
): McpConfig {
  const read = (name: string) => env[name]?.trim() || undefined;

  const card = read("MOORING_CARD");
  if (!card || !StrKey.isValidContract(card)) {
    throw new Error("MOORING_CARD must be set to the card's contract address (C...)");
  }

  const agentSecret = read("MOORING_AGENT_SECRET");
  if (agentSecret !== undefined) {
    try {
      Keypair.fromSecret(agentSecret);
    } catch {
      throw new Error("MOORING_AGENT_SECRET is not a Stellar secret key (S...)");
    }
  }

  const network = read("MOORING_NETWORK") ?? "stellar:testnet";
  if (network !== "stellar:testnet" && network !== "stellar:pubnet") {
    throw new Error("invalid_network: MOORING_NETWORK must be stellar:testnet or stellar:pubnet");
  }
  const rpcUrl = read("MOORING_RPC_URL");
  const allowPubnet = read("MOORING_ALLOW_PUBNET") === "1";
  if (network === "stellar:pubnet") {
    if (!allowPubnet) throw new Error("pubnet_locked: stellar:pubnet needs MOORING_ALLOW_PUBNET=1");
    if (!rpcUrl) throw new Error("rpc_required: stellar:pubnet needs MOORING_RPC_URL");
  }

  const appUrl = (read("MOORING_APP_URL") ?? DEFAULT_APP_URL).replace(/\/+$/, "");
  if (!/^https?:\/\//.test(appUrl) || !URL.canParse(appUrl)) {
    throw new Error("MOORING_APP_URL must be an http(s) URL");
  }

  // A JSON parse error may span several lines; the message here is one.
  let caps: GuardCaps;
  try {
    const guard = loadGuardConfig(cwd, env);
    caps = parseGuardConfig({ ...guard, dailyCap: guard.dailyCap ?? DEFAULT_DAILY_CAP });
  } catch (err) {
    throw new Error((err instanceof Error ? err.message : String(err)).replace(/\s*\n[\s\S]*/, ""));
  }
  return {
    card,
    agentSecret,
    network,
    rpcUrl,
    appUrl,
    stateDir: read("MOORING_HOME") ?? path.join(home, ".mooring"),
    caps,
    reportDenials: read("MOORING_REPORT_DENIALS") !== "0",
    allowPubnet,
  };
}
