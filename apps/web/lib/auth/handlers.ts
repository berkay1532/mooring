/**
 * Request handlers for the owner session (spec §2.3), built from injected deps
 * like the indexer's; `lib/auth/defaults.ts` does the production wiring.
 */
import { StrKey } from "@stellar/stellar-sdk";

import { createRateLimiter } from "../merchants/ratelimit";
import { buildChallenge, verifyChallenge } from "./challenge";
import { issueSession, requireOwner, SESSION_COOKIE, SESSION_TTL_SECONDS, usableSecret } from "./session";

export interface AuthHandlerDeps {
  /** Read per request so a missing secret yields 503, not a crash at import. */
  secret: () => string | undefined;
  networkPassphrase: string;
  /** Unix seconds. */
  now?: () => number;
  /** Set only in mock-wallet mode: this account may verify an unsigned challenge. */
  mockOwner?: string;
  limiter?: { take(key: string): boolean };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function sessionCookie(req: Request, value: string, maxAge: number): string {
  const host = new URL(req.url).hostname;
  const local = host === "localhost" || host === "127.0.0.1";
  return [
    `${SESSION_COOKIE}=${value}`,
    "HttpOnly",
    ...(local ? [] : ["Secure"]),
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${maxAge}`,
  ].join("; ");
}

/** A cross-site form cannot send this type without a preflight, so state-changing routes require it. */
export function isJsonRequest(req: Request): boolean {
  return req.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase() === "application/json";
}

const unsupportedType = () => json({ error: "unsupported_media_type" }, 415);

async function bodyString(req: Request, name: string): Promise<string> {
  try {
    const value = ((await req.json()) as Record<string, unknown> | null)?.[name];
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

export function createAuthHandlers(deps: AuthHandlerDeps) {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const limiter = deps.limiter ?? createRateLimiter({ limit: 30, windowMs: 60_000 });

  /** Every auth route: feature switch first, then the per-IP limit. */
  function guarded(handle: (req: Request, secret: string) => Promise<Response>) {
    return async (req: Request): Promise<Response> => {
      const secret = deps.secret();
      if (!usableSecret(secret)) return json({ error: "alerts_disabled" }, 503);
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
      if (!limiter.take(ip)) return json({ error: "rate_limited" }, 429, { "retry-after": "60" });
      return handle(req, secret);
    };
  }

  return {
    /** POST /api/auth/challenge { owner } */
    challenge: guarded(async (req, secret) => {
      const owner = await bodyString(req, "owner");
      if (!StrKey.isValidEd25519PublicKey(owner)) return json({ error: "invalid_owner" }, 400);
      return json(buildChallenge({ owner, secret, networkPassphrase: deps.networkPassphrase, now: now() }));
    }),

    /** POST /api/auth/verify { xdr } — sets the session cookie. */
    verify: guarded(async (req, secret) => {
      if (!isJsonRequest(req)) return unsupportedType();
      const xdr = await bodyString(req, "xdr");
      if (!xdr) return json({ error: "invalid_body" }, 400);
      const at = now();
      const result = verifyChallenge({
        xdr,
        secret,
        networkPassphrase: deps.networkPassphrase,
        now: at,
        allowUnsignedFor: deps.mockOwner,
      });
      if ("error" in result) return json({ error: result.error }, result.error === "malformed" ? 400 : 401);
      const cookie = sessionCookie(req, issueSession(result.owner, secret, at), SESSION_TTL_SECONDS);
      return json({ owner: result.owner }, 200, { "set-cookie": cookie });
    }),

    /** GET /api/auth/session */
    session: guarded(async (req, secret) => json({ owner: requireOwner(req, secret, now())?.owner ?? null })),

    /** POST /api/auth/logout */
    logout: guarded(async (req) =>
      isJsonRequest(req) ? json({ owner: null }, 200, { "set-cookie": sessionCookie(req, "", 0) }) : unsupportedType(),
    ),
  };
}

export type AuthHandlers = ReturnType<typeof createAuthHandlers>;
