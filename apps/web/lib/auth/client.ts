/** Browser side of the owner session: challenge → wallet signature → cookie. */

export type SignChallenge = (xdr: string, opts: { networkPassphrase: string; address: string }) => Promise<string>;

/** `message` is the server's error code (`bad_signature`, `alerts_disabled`, …). */
export class AuthError extends Error {
  constructor(
    code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = "AuthError";
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/auth/${path}`, init);
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !body) throw new AuthError(body?.error ?? "request_failed", res.status);
  return body;
}

function post(body?: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

export async function signIn(sign: SignChallenge, owner: string, networkPassphrase: string): Promise<{ owner: string }> {
  const { xdr } = await call<{ xdr: string }>("challenge", post({ owner }));
  const signed = await sign(xdr, { networkPassphrase, address: owner });
  return call<{ owner: string }>("verify", post({ xdr: signed }));
}

/** `disabled` means the server has no auth secret: hide the owner-only UI. */
export async function fetchSession(): Promise<{ owner: string | null; disabled: boolean }> {
  try {
    const { owner } = await call<{ owner: string | null }>("session");
    return { owner, disabled: false };
  } catch (e) {
    if (e instanceof AuthError && e.message === "alerts_disabled") return { owner: null, disabled: true };
    throw e;
  }
}

export async function signOut(): Promise<void> {
  await call("logout", post());
}
