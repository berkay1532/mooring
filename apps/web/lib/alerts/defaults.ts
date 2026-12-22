/** Production wiring for the alert settings handlers — kept out of the route files so they stay one-liners. */
import { requireOwner } from "../auth/session";
import { config } from "../config";
import { getSql } from "../indexer/db";
import { alertSendDeps, indexerEnabled, lookupAll, readCard } from "../indexer/defaults";
import { assertHostAllowed } from "../merchants/guard";
import { createRateLimiter } from "../merchants/ratelimit";
import { createAlertSettingsHandlers, type AlertSettingsHandlers } from "./settings";

let memo: AlertSettingsHandlers | null = null;

export function alertSettingsHandlers(): AlertSettingsHandlers {
  if (memo) return memo;
  const { fetch: email, webhookFetch, resendApiKey, from, appUrl } = alertSendDeps();
  const allowLocal = process.env.MOORING_RESOLVER_ALLOW_LOCAL === "1";
  memo = createAlertSettingsHandlers({
    sql: getSql,
    enabled: indexerEnabled,
    secret: () => process.env.MOORING_AUTH_SECRET,
    sessionOwner: (req) => requireOwner(req, process.env.MOORING_AUTH_SECRET, Math.floor(Date.now() / 1000))?.owner ?? null,
    readCard: async (card) => {
      const { wasmHash, owner, label } = await readCard(card);
      return wasmHash === config.cardWasmHash && owner ? { owner, label: label ?? null } : null;
    },
    send: { email, webhook: webhookFetch ?? email },
    resendApiKey,
    from,
    isPrivateHost: async (url) => (await assertHostAllowed(url, { allowLocal, lookup: lookupAll })) !== null,
    allowLocal,
    limiter: createRateLimiter({ limit: 60, windowMs: 60_000 }),
    appUrl,
  });
  return memo;
}
