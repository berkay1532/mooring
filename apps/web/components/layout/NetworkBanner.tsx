import { config } from "@/lib/config";

const PUBNET_NOTICE =
  "Pubnet build — Mooring's factory is not deployed on mainnet yet; cards cannot be created here";

/**
 * A one-line strip on every page when the build is not the usual testnet one:
 * it targets pubnet, or its network settings were refused and it fell back to
 * testnet (`config.networkWarning`).
 */
export function NetworkBanner() {
  const text = config.network === "stellar:pubnet" ? PUBNET_NOTICE : config.networkWarning;
  if (!text) return null;
  return (
    <p
      role="status"
      className="border-b border-amber/30 bg-amber/10 px-6 py-2 text-center font-mono text-xs text-text-hi sm:px-8"
    >
      {text}
    </p>
  );
}
