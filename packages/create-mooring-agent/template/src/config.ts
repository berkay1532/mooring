import { Networks } from "@stellar/stellar-sdk";
import { resolveNetwork, type StellarNetwork } from "@mooring-live/x402-client";

/**
 * The settings `.env` provides; a refused one exits with the reason.
 * stellar:pubnet needs both MOORING_ALLOW_PUBNET=1 and MOORING_RPC_URL.
 */
export function readEnv(): {
  network: StellarNetwork;
  rpcUrl: string | undefined;
  passphrase: string;
  /** Whether a denied payment's signed receipt is sent to the Mooring app. */
  reportDenials: boolean;
} {
  const rpcUrl = process.env.MOORING_RPC_URL?.trim() || undefined;
  let network: StellarNetwork;
  try {
    network = resolveNetwork({ network: process.env.MOORING_NETWORK?.trim() || undefined, rpcUrl }).network;
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const reportDenials = process.env.MOORING_REPORT_DENIALS?.trim() !== "0";
  return {
    network,
    rpcUrl,
    passphrase: network === "stellar:pubnet" ? Networks.PUBLIC : Networks.TESTNET,
    reportDenials,
  };
}

/** The Soroban RPC to read the card through: MOORING_RPC_URL, else the network's public testnet RPC. */
export function rpcUrlFor(rpcUrl: string | undefined): string {
  return rpcUrl ?? "https://soroban-testnet.stellar.org";
}

/** A required variable from `.env`. */
export function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) fail(`Missing ${name}: copy .env.example to .env and fill it in.`);
  return value;
}

export function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** The stellar.expert page for a transaction. */
export function explorerUrl(network: StellarNetwork, hash: string): string {
  return `https://stellar.expert/explorer/${network === "stellar:pubnet" ? "public" : "testnet"}/tx/${hash}`;
}
