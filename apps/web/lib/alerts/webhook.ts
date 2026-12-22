/**
 * One signed webhook delivery, and the SSRF-guarded fetch it runs through in
 * production: the URL is owner-supplied, so it is checked and pinned on every send.
 */
import { createHmac } from "node:crypto";

import { assertHostAllowed, validateUrl } from "../merchants/guard";
import type { AlertEvent } from "./evaluate";

export interface SendWebhookInput {
  url: string;
  secret: string;
  event: AlertEvent;
  body: object;
  fetch: typeof globalThis.fetch;
  timeoutMs?: number;
}

/** `detail` never contains the secret or the URL (which may carry a token). */
export interface SendWebhookResult {
  ok: boolean;
  status: number | null;
  detail: string | null;
}

export async function sendWebhook({ url, secret, event, body, fetch, timeoutMs = 5000 }: SendWebhookInput): Promise<SendWebhookResult> {
  const raw = JSON.stringify(body);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mooring-event": event.kind,
        "x-mooring-signature": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`,
        // Part of the key is agent-supplied; header values must be printable ASCII.
        "x-mooring-delivery": event.dedupeKey.replace(/[^\x20-\x7e]/g, "?"),
      },
      body: raw,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => {});
    return { ok: res.ok, status: res.status, detail: res.ok ? null : `HTTP ${res.status}` };
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    const message = e instanceof Error ? e.message : "";
    const detail = name === "TimeoutError" ? "timeout" : /^(blocked_url|invalid_url|unreachable)$/.test(message) ? message : "request failed";
    return { ok: false, status: null, detail };
  }
}

export interface GuardedFetchDeps {
  /** Allows http and private hosts (local development only). */
  allowLocal: boolean;
  lookup: (host: string) => Promise<string[]>;
  fetch: typeof globalThis.fetch;
  dispatcherFor?: (hostname: string, addresses: string[]) => unknown;
  closeDispatcher?: (dispatcher: unknown) => Promise<void> | void;
}

/**
 * A `fetch` that only reaches public https hosts, connects to the addresses it
 * checked and follows no redirect. The response carries the status alone.
 */
export function createGuardedFetch(deps: GuardedFetchDeps): typeof globalThis.fetch {
  return async (input, init = {}) => {
    const valid = validateUrl(String(input), { allowLocal: deps.allowLocal });
    if (!valid.ok) throw new Error(valid.code);
    const { url } = valid;
    let addresses: string[] | undefined;
    const lookup = async (host: string) => (addresses ??= await deps.lookup(host));
    // The caller's deadline covers the DNS lookup too.
    const aborted = new Promise<never>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
    const denied = await Promise.race([assertHostAllowed(url, { allowLocal: deps.allowLocal, lookup }), aborted]);
    if (denied) throw new Error(denied.code);
    const bare = url.hostname.replace(/^\[|\]$/g, "");
    const dispatcher = deps.dispatcherFor?.(url.hostname, /^[\d.]+$|:/.test(bare) ? [bare] : await lookup(url.hostname));
    try {
      const res = await deps.fetch(url.href, { ...init, redirect: "manual", ...(dispatcher ? { dispatcher } : {}) } as RequestInit);
      return new Response(null, { status: res.status });
    } finally {
      if (dispatcher) await Promise.resolve(deps.closeDispatcher?.(dispatcher)).catch(() => {});
    }
  };
}
