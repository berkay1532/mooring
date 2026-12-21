/** Production wiring for the auth handlers — kept out of the route files so they stay one-liners. */
import { config } from "../config";
import { MOCK_ADDRESS } from "../wallet/mock";
import { createAuthHandlers, type AuthHandlers } from "./handlers";

let memo: AuthHandlers | null = null;

export function authHandlers(): AuthHandlers {
  memo ??= createAuthHandlers({
    secret: () => process.env.MOORING_AUTH_SECRET,
    networkPassphrase: config.networkPassphrase,
    // The mock wallet cannot sign. The bypass exists only in a mock-wallet build.
    mockOwner: process.env.NEXT_PUBLIC_WALLET === "mock" ? MOCK_ADDRESS : undefined,
  });
  return memo;
}
