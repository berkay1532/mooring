export type StellarNetwork = "stellar:testnet" | "stellar:pubnet";

/**
 * Every read below must spell `process.env.NEXT_PUBLIC_…` out in full.
 * Next.js inlines a public variable by textually substituting that exact
 * expression at build time; a dynamic lookup (`process.env[name]`) is left
 * as-is and reads an empty object in the browser bundle, so the whole app
 * would throw "Missing NEXT_PUBLIC_…" on load in a production build while
 * working perfectly in `next dev`. The name is therefore passed alongside
 * the value, only so the error message can still say which one is missing.
 *
 * Two guards keep it that way: `test/unit/config.test.ts` asserts on this
 * file's source text (under vitest both forms behave identically, so no
 * behavioural test can catch the regression), and the Playwright suite builds
 * and serves the app for real, which is how the bug was found in the first
 * place.
 */
function required(name: string, value: string | undefined): string {
  if (!value) throw new Error(`Missing ${name} — copy apps/web/.env.example to .env.local`);
  return value;
}

/** Validates a 32-byte hex hash and normalizes it to lowercase. */
function wasmHash(value: string): string {
  const hex = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error("NEXT_PUBLIC_CARD_WASM_HASH must be 64 hex characters");
  }
  return hex;
}

/** True outside a production build (`next dev`, vitest). */
export const isDev = process.env.NODE_ENV !== "production";

interface NetworkSettings {
  network: StellarNetwork;
  rpcUrl: string;
  networkPassphrase: string;
  /** Empty only on a pubnet build: Mooring's factory is not deployed there yet. */
  factory: string;
  usdc: string;
  /**
   * The hex WASM hash of the Mooring card contract. A contract is treated as
   * a card (its `info()` trusted, owner actions offered) only when its
   * instance runs exactly this code — see `lib/chain/verify.ts`.
   */
  cardWasmHash: string;
  /** Why the build runs on testnet although its variables name another network. */
  networkWarning?: string;
}

/**
 * The public testnet deployment, as in `.env.example`. A build whose network
 * is refused uses all of it, never a mix with the values set for the other
 * network.
 */
const TESTNET: NetworkSettings = {
  network: "stellar:testnet",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  factory: "CBMSK4OSNLBEXTJWNEWX422RPVDEUNFEWADTSPECGBI26ESDYW65AUSE",
  usdc: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  cardWasmHash: "158b6acf3cde928e2c9c18c9e0f79fd29f7b847b7c73908c3972ef923c85d20f",
};

function networkSettings(): NetworkSettings {
  const network = required("NEXT_PUBLIC_STELLAR_NETWORK", process.env.NEXT_PUBLIC_STELLAR_NETWORK);
  if (network !== "stellar:testnet" && network !== "stellar:pubnet") {
    return {
      ...TESTNET,
      networkWarning:
        "NEXT_PUBLIC_STELLAR_NETWORK must be stellar:testnet or stellar:pubnet; this build runs on Stellar testnet",
    };
  }
  const pubnet = network === "stellar:pubnet";
  if (pubnet && process.env.NEXT_PUBLIC_ALLOW_PUBNET !== "1") {
    return {
      ...TESTNET,
      networkWarning:
        "stellar:pubnet is locked until the audit (NEXT_PUBLIC_ALLOW_PUBNET=1 unlocks it); this build runs on Stellar testnet",
    };
  }
  return {
    network,
    rpcUrl: required("NEXT_PUBLIC_RPC_URL", process.env.NEXT_PUBLIC_RPC_URL),
    networkPassphrase: required(
      "NEXT_PUBLIC_NETWORK_PASSPHRASE",
      process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE,
    ),
    factory: pubnet
      ? (process.env.NEXT_PUBLIC_FACTORY_ADDRESS ?? "")
      : required("NEXT_PUBLIC_FACTORY_ADDRESS", process.env.NEXT_PUBLIC_FACTORY_ADDRESS),
    usdc: required("NEXT_PUBLIC_USDC_SAC", process.env.NEXT_PUBLIC_USDC_SAC),
    cardWasmHash: wasmHash(
      required("NEXT_PUBLIC_CARD_WASM_HASH", process.env.NEXT_PUBLIC_CARD_WASM_HASH),
    ),
  };
}

export const config = {
  ...networkSettings(),
  docsUrl:
    process.env.NEXT_PUBLIC_DOCS_URL ??
    "https://github.com/berkay1532/mooring/blob/main/docs/x402-integration.md",
  walletMode: (process.env.NEXT_PUBLIC_WALLET ?? "freighter") as "freighter" | "mock",
} as const;
