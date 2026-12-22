import { getNetworkPassphrase } from "@x402/stellar";
import type { StellarNetwork } from "./scheme.js";

export const USDC_BY_NETWORK: Record<StellarNetwork, string> = {
  "stellar:testnet": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  "stellar:pubnet": "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
};

export const FACILITATOR_BY_NETWORK: Record<StellarNetwork, string> = {
  "stellar:testnet": "https://channels.openzeppelin.com/x402/testnet",
  "stellar:pubnet": "https://channels.openzeppelin.com/x402",
};

export const EXPLORER_BY_NETWORK: Record<StellarNetwork, string> = {
  "stellar:testnet": "https://stellar.expert/explorer/testnet",
  "stellar:pubnet": "https://stellar.expert/explorer/public",
};

/** Pubnet has no default: the caller picks a provider. */
const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";

const MESSAGES: Record<PubnetLocked["code"], string> = {
  pubnet_locked:
    "stellar:pubnet is behind a flag until the audit: set MOORING_ALLOW_PUBNET=1. " +
    "There is no Mooring factory on pubnet; cards cannot be created there yet.",
  rpc_required:
    "stellar:pubnet needs an RPC URL (--rpc or MOORING_RPC_URL); " +
    "pick a provider from developers.stellar.org/docs/data/apis/rpc/providers",
  invalid_network: "the network must be stellar:testnet or stellar:pubnet",
};

/**
 * A network configuration the client refuses; `code` says why. The message
 * starts with the code, so `explainDenial` still knows it from the text alone.
 */
export class PubnetLocked extends Error {
  readonly code: "pubnet_locked" | "rpc_required" | "invalid_network";

  constructor(code: PubnetLocked["code"], message: string = MESSAGES[code]) {
    super(`${code}: ${message}`);
    this.name = "PubnetLocked";
    this.code = code;
  }
}

export type NetworkConfig = {
  network: StellarNetwork;
  passphrase: string;
  rpcUrl: string;
  usdc: string;
  facilitatorUrl: string;
  explorerBase: string;
};

/** `process.env`, or nothing where there is no `process` (a browser). */
function processEnv(): Record<string, string | undefined> {
  return typeof process !== "undefined" ? process.env : {};
}

/**
 * What the client needs to talk to a network, and the gate in front of
 * `stellar:pubnet`: it takes `allowPubnet` (or `MOORING_ALLOW_PUBNET=1`) and an
 * RPC URL (`rpcUrl`, or `MOORING_RPC_URL`). The network defaults to testnet,
 * which has a public RPC to fall back on. It does no I/O.
 *
 * @throws PubnetLocked
 */
export function resolveNetwork(
  input: { network?: string; rpcUrl?: string; allowPubnet?: boolean; usdc?: string },
  env: Record<string, string | undefined> = processEnv(),
): NetworkConfig {
  const network = input.network ?? "stellar:testnet";
  if (network !== "stellar:testnet" && network !== "stellar:pubnet") {
    throw new PubnetLocked("invalid_network");
  }
  const pubnet = network === "stellar:pubnet";
  if (pubnet && !input.allowPubnet && env.MOORING_ALLOW_PUBNET !== "1") {
    throw new PubnetLocked("pubnet_locked");
  }
  const rpcUrl =
    input.rpcUrl?.trim() || env.MOORING_RPC_URL?.trim() || (pubnet ? undefined : TESTNET_RPC_URL);
  if (!rpcUrl) throw new PubnetLocked("rpc_required");
  return {
    network,
    passphrase: getNetworkPassphrase(network),
    rpcUrl,
    usdc: input.usdc ?? USDC_BY_NETWORK[network],
    facilitatorUrl: FACILITATOR_BY_NETWORK[network],
    explorerBase: EXPLORER_BY_NETWORK[network],
  };
}
