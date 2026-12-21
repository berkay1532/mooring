import { pay, readCardInfo, readMerchants } from "@mooring-live/x402-client";
import { appendReceipt, fileGuard, readReceipts } from "@mooring-live/x402-client/node";
import type { McpConfig } from "./config.js";
import type { ToolDeps } from "./tools.js";

const RPC_TIMEOUT_MS = 10_000;

/** `promise`, or a rejection once `ms` have passed, so a hanging read cannot stall a tool. */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** The tools' real dependencies: the client, the network and the state directory. */
export function createDeps(config: McpConfig): ToolDeps {
  return {
    config,
    fetch: globalThis.fetch,
    readCardInfo: (rpcUrl, passphrase, card) =>
      withTimeout(readCardInfo(rpcUrl, passphrase, card), RPC_TIMEOUT_MS, "RPC read"),
    readMerchants: (rpcUrl, passphrase, card) =>
      withTimeout(readMerchants(rpcUrl, passphrase, card), RPC_TIMEOUT_MS, "RPC read"),
    guard: fileGuard({ stateDir: config.stateDir, caps: config.caps }),
    readReceipts,
    appendReceipt,
    pay,
  };
}
