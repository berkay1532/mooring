// @vitest-environment node
import { Keypair, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchSession, signIn, signOut } from "../../lib/auth/client";
import { createAuthHandlers, type AuthHandlerDeps } from "../../lib/auth/handlers";
import { MOCK_ADDRESS } from "../../lib/wallet/mock";

const PASS = "Test SDF Network ; September 2015";
const SECRET = "s".repeat(32);
const NOW = 1_800_000_000;
const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5));

const make = (over: Partial<AuthHandlerDeps> = {}) =>
  createAuthHandlers({ secret: () => SECRET, networkPassphrase: PASS, now: () => NOW, ...over });

const post = (path: string, body?: unknown, origin = "https://app.mooring.live", headers: Record<string, string> = {}) =>
  new Request(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
const get = (cookie?: string) =>
  new Request("https://app.mooring.live/api/auth/session", { headers: cookie ? { cookie } : {} });

function sign(x: string, by: Keypair = owner): string {
  const tx = TransactionBuilder.fromXDR(x, PASS) as Transaction;
  tx.sign(by);
  return tx.toXDR();
}

async function challenge(h: ReturnType<typeof make>, who: string): Promise<string> {
  const res = await h.challenge(post("/api/auth/challenge", { owner: who }));
  expect(res.status).toBe(200);
  return ((await res.json()) as { xdr: string }).xdr;
}

describe("auth/handlers", () => {
  it("answers 503 on every route without a usable secret", async () => {
    for (const secret of [undefined, "", "too-short"]) {
      const h = make({ secret: () => secret });
      const responses = [
        await h.challenge(post("/api/auth/challenge", { owner: owner.publicKey() })),
        await h.verify(post("/api/auth/verify", { xdr: "x" })),
        await h.session(get()),
        await h.logout(post("/api/auth/logout")),
      ];
      for (const res of responses) {
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: "alerts_disabled" });
      }
    }
  });

  it("signs in: challenge → verify sets the cookie, session reads it back", async () => {
    const h = make();
    const res = await h.verify(post("/api/auth/verify", { xdr: sign(await challenge(h, owner.publicKey())) }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ owner: owner.publicKey() });
    const set = res.headers.get("set-cookie")!;
    expect(set).toMatch(/^mooring_owner=[\w-]+\.[\w-]+;/);
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=86400"]) expect(set.split("; ")).toContain(attr);

    const cookie = set.split(";")[0]!;
    expect(await (await h.session(get(cookie))).json()).toEqual({ owner: owner.publicKey() });
    expect(await (await h.session(get())).json()).toEqual({ owner: null });
  });

  it("omits Secure on localhost only", async () => {
    const h = make();
    for (const [origin, secure] of [
      ["http://localhost:3000", false],
      ["http://127.0.0.1:3000", false],
      ["https://app.mooring.live", true],
    ] as const) {
      const xdr = sign(await challenge(h, owner.publicKey()));
      const res = await h.verify(post("/api/auth/verify", { xdr }, origin));
      expect(res.headers.get("set-cookie")!.split("; ").includes("Secure")).toBe(secure);
    }
  });

  it("logout clears the cookie", async () => {
    const res = await make().logout(post("/api/auth/logout"));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/^mooring_owner=;.*Max-Age=0/);
  });

  it("requires a JSON content type on verify and logout", async () => {
    const h = make();
    const xdr = sign(await challenge(h, owner.publicKey()));
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
      for (const res of [
        await h.verify(post("/api/auth/verify", { xdr }, undefined, { "content-type": type })),
        await h.logout(post("/api/auth/logout", undefined, undefined, { "content-type": type })),
      ]) {
        expect(res.status).toBe(415);
        expect(await res.json()).toEqual({ error: "unsupported_media_type" });
        expect(res.headers.get("set-cookie")).toBeNull();
      }
    }
    const withCharset = post("/api/auth/verify", { xdr }, undefined, { "content-type": "application/json; charset=utf-8" });
    expect((await h.verify(withCharset)).status).toBe(200);
  });

  it("rejects bad input", async () => {
    const h = make();
    for (const body of ["{", "null", { owner: "nope" }, {}]) {
      expect((await h.challenge(post("/api/auth/challenge", body))).status).toBe(400);
    }
    for (const body of ["{", "null", {}, { xdr: 1 }]) {
      const res = await h.verify(post("/api/auth/verify", body));
      expect(res.status).toBe(400);
    }
    const garbage = await h.verify(post("/api/auth/verify", { xdr: "garbage" }));
    expect(garbage.status).toBe(400);
    expect(await garbage.json()).toEqual({ error: "malformed" });
    const unsigned = await h.verify(post("/api/auth/verify", { xdr: await challenge(h, owner.publicKey()) }));
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toEqual({ error: "bad_signature" });
    expect(unsigned.headers.get("set-cookie")).toBeNull();
  });

  it("with mockOwner accepts an unsigned challenge for that address only", async () => {
    const h = make({ mockOwner: MOCK_ADDRESS });
    const ok = await h.verify(post("/api/auth/verify", { xdr: await challenge(h, MOCK_ADDRESS) }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ owner: MOCK_ADDRESS });

    const no = await h.verify(post("/api/auth/verify", { xdr: await challenge(h, owner.publicKey()) }));
    expect(no.status).toBe(401);
    expect(await no.json()).toEqual({ error: "bad_signature" });
  });

  it("without mockOwner the unsigned mock challenge is rejected", async () => {
    const h = make();
    const res = await h.verify(post("/api/auth/verify", { xdr: await challenge(h, MOCK_ADDRESS) }));
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("limits each IP to 30 requests a minute", async () => {
    const h = make();
    const hit = (ip: string) => h.session(new Request("https://app.local/x", { headers: { "x-forwarded-for": ip } }));
    for (let i = 0; i < 30; i++) expect((await hit("1.1.1.1")).status).toBe(200);
    expect((await hit("1.1.1.1")).status).toBe(429);
    expect((await hit("2.2.2.2")).status).toBe(200);
  });
});

describe("auth/defaults", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    ["mock", 200],
    ["freighter", 401],
    [undefined, 401],
  ])("with NEXT_PUBLIC_WALLET=%s an unsigned mock challenge answers %i", async (wallet, status) => {
    vi.stubEnv("NEXT_PUBLIC_WALLET", wallet);
    vi.stubEnv("MOORING_AUTH_SECRET", SECRET);
    vi.resetModules();
    const h = (await import("../../lib/auth/defaults")).authHandlers();
    const res = await h.challenge(post("/api/auth/challenge", { owner: MOCK_ADDRESS }));
    const { xdr } = (await res.json()) as { xdr: string };
    expect((await h.verify(post("/api/auth/verify", { xdr }))).status).toBe(status);
  });
});

describe("auth/client", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Routes the client's fetch calls into the handlers, keeping the cookie like a browser. */
  function wire(h: ReturnType<typeof make>) {
    let jar = "";
    vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
      const req = new Request(`https://app.mooring.live${path}`, { ...init, headers: { ...init.headers, cookie: jar } });
      const route = path.split("/").pop() as "challenge" | "verify" | "session" | "logout";
      const res = await h[route](req);
      const set = res.headers.get("set-cookie");
      if (set) jar = set.split(";")[0]!;
      return res;
    });
  }

  it("signs in, reads the session and signs out", async () => {
    wire(make());
    const signer = vi.fn(async (x: string, _opts: { networkPassphrase: string; address: string }) => sign(x));
    expect(await fetchSession()).toEqual({ owner: null, disabled: false });
    expect(await signIn(signer, owner.publicKey(), PASS)).toEqual({ owner: owner.publicKey() });
    expect(signer).toHaveBeenCalledWith(expect.any(String), { networkPassphrase: PASS, address: owner.publicKey() });
    expect(await fetchSession()).toEqual({ owner: owner.publicKey(), disabled: false });
    await signOut();
    expect(await fetchSession()).toEqual({ owner: null, disabled: false });
  });

  it("surfaces the server's error code and the disabled state", async () => {
    wire(make());
    await expect(signIn(async (x) => x, owner.publicKey(), PASS)).rejects.toThrow("bad_signature");
    wire(make({ secret: () => undefined }));
    expect(await fetchSession()).toEqual({ owner: null, disabled: true });
    await expect(signIn(async (x) => x, owner.publicKey(), PASS)).rejects.toThrow("alerts_disabled");
  });
});
