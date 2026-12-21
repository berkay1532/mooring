import { formatUsdc } from "@mooring-live/x402-client";

/** Base units as a decimal USDC string. */
export function usdc(baseUnits: bigint | string): string {
  return formatUsdc(baseUnits);
}

/** Unix seconds as an ISO instant; `null` when no date can hold them. */
export function isoFromUnix(seconds: bigint | number): string | null {
  const date = new Date(Number(seconds) * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
