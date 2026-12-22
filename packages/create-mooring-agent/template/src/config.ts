import { resolveNetwork, type NetworkConfig, type StellarNetwork } from "@mooring-live/x402-client";

/**
 * The settings `.env` provides; a refused one exits with the reason.
 * stellar:pubnet needs both MOORING_ALLOW_PUBNET=1 and MOORING_RPC_URL.
 */
export function readEnv(): {
  network: StellarNetwork;
  /** MOORING_RPC_URL, else the public testnet RPC. */
  rpcUrl: string;
  passphrase: string;
  /** Whether a denied payment's signed receipt is sent to the Mooring app. */
  reportDenials: boolean;
} {
  let net: NetworkConfig;
  try {
    net = resolveNetwork({ network: process.env.MOORING_NETWORK?.trim() || undefined });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const reportDenials = process.env.MOORING_REPORT_DENIALS?.trim() !== "0";
  return { network: net.network, rpcUrl: net.rpcUrl, passphrase: net.passphrase, reportDenials };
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
