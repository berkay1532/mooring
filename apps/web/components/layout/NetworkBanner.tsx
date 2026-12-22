import { config } from "@/lib/config";

const PUBNET_NOTICE = "Pubnet build";
const NO_FACTORY_NOTICE =
  "Pubnet build — Mooring's factory is not deployed on mainnet yet; cards cannot be created here";

/**
 * A one-line strip on every page when the build is not the usual testnet one:
 * it targets pubnet (with a word on card creation while it has no factory), or its network settings were refused and it fell back to
 * testnet (`config.networkWarning`).
 */
export function NetworkBanner() {
  const pubnetText = config.factory ? PUBNET_NOTICE : NO_FACTORY_NOTICE;
  const text = config.network === "stellar:pubnet" ? pubnetText : config.networkWarning;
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
