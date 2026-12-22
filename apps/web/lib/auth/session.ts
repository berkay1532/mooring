/**
 * Stateless owner session: `base64url({owner, exp}) . base64url(HMAC)` in an
 * HttpOnly cookie. Server-only. Times are unix seconds.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "mooring_owner";
export const SESSION_TTL_SECONDS = 86_400;

/** `MOORING_AUTH_SECRET` must be at least 32 bytes; anything shorter counts as unset. */
export function usableSecret(secret: string | undefined): secret is string {
  return !!secret && Buffer.byteLength(secret) >= 32;
}

// Prefixed so a session MAC can never coincide with a challenge-nonce MAC under the same secret.
function mac(body: string, secret: string): Buffer {
  return Buffer.from(createHmac("sha256", secret).update(`session|${body}`).digest("base64url"));
}

export function issueSession(owner: string, secret: string, now: number): string {
  const body = Buffer.from(JSON.stringify({ owner, exp: now + SESSION_TTL_SECONDS })).toString("base64url");
  return `${body}.${mac(body, secret).toString()}`;
}

/** Takes the cookie's value (not the whole header). */
export function readSession(cookie: string | null | undefined, secret: string, now: number): { owner: string } | null {
  const [body, tag, ...rest] = (cookie ?? "").split(".");
  if (!body || !tag || rest.length) return null;
  const given = Buffer.from(tag);
  const expected = mac(body, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const { owner, exp } = JSON.parse(Buffer.from(body, "base64url").toString()) as { owner?: unknown; exp?: unknown };
    if (typeof owner !== "string" || typeof exp !== "number" || exp <= now) return null;
    return { owner };
  } catch {
    return null;
  }
}

/** The signed-in owner of a request, or null. For owner-only routes. */
export function requireOwner(req: Request, secret: string | undefined, now: number): { owner: string } | null {
  if (!usableSecret(secret)) return null;
  for (const pair of (req.headers.get("cookie") ?? "").split(";")) {
    const [name, ...value] = pair.trim().split("=");
    if (name !== SESSION_COOKIE) continue;
    const session = readSession(value.join("="), secret, now);
    if (session) return session;
  }
  return null;
}
