// @vitest-environment node
import { createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAlertSettingsHandlers, type AlertSettingsHandlerDeps } from "../../lib/alerts/settings";
import { getAlertSettings, listAlertLog } from "../../lib/alerts/store";
import { getCard, insertCard } from "../../lib/indexer/store";
import { assertHostAllowed } from "../../lib/merchants/guard";
import { testDb } from "../helpers/pglite";

const CARD = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const CARD2 = "CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ";
/** On chain, but not in `cards`. */
const UNINDEXED = "CBI3L3KLF63F2I72ZGHVC766JZCDPBCTLQVLP7X36G5MB3DVD62CV7RY";
const OWNER = "GOWNER";
const SECRET = "s".repeat(32);
const APP = "https://app.mooring.live";
const HOOK = "https://hooks.example/x";
const MAIL = "owner@example.com";
const KEY = "re_test_placeholder";

type Db = Awaited<ReturnType<typeof testDb>>;
let sql: Db;
/** Offset from the real clock: `alert_log.created_at` is the database's. */
let skew: number;

interface Call {
  url: string;
  init: RequestInit;
}
let mails: Call[];
let hooks: Call[];

const recorder = (calls: () => Call[], respond: () => Response = () => Response.json({ id: "re_1" })) =>
  (async (url: unknown, init: RequestInit = {}) => {
    calls().push({ url: String(url), init });
    return respond();
  }) as typeof globalThis.fetch;

const make = (over: Partial<AlertSettingsHandlerDeps> = {}) => {
  const allowLocal = over.allowLocal ?? false;
  return createAlertSettingsHandlers({
    sql: () => sql,
    enabled: () => true,
    secret: () => SECRET,
    sessionOwner: (req) => req.headers.get("x-test-owner"),
    readCard: async (card) => (card === UNINDEXED ? { owner: OWNER, label: "Research" } : null),
    send: { email: recorder(() => mails), webhook: recorder(() => hooks) },
    resendApiKey: KEY,
    from: "Mooring <alerts@mooring.live>",
    isPrivateHost: async (url) =>
      (await assertHostAllowed(url, { allowLocal, lookup: async () => ["93.184.216.34"] })) !== null,
    allowLocal,
    limiter: { take: () => true },
    now: () => Date.now() + skew++,
    appUrl: APP,
    ...over,
  });
};

const ctx = (card = CARD) => ({ params: Promise.resolve({ card }) });

function req(method: string, body?: unknown, o: { owner?: string | null; type?: string | null; url?: string } = {}) {
  const headers: Record<string, string> = {};
  const owner = o.owner === undefined ? OWNER : o.owner;
  if (owner) headers["x-test-owner"] = owner;
  const type = o.type === undefined ? "application/json" : o.type;
  if (type) headers["content-type"] = type;
  return new Request(o.url ?? `${APP}/api/cards/${CARD}/alerts`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

const body = (over: Record<string, unknown> = {}) => ({ onDenial: true, onBudget80: true, ...over });

async function put(h: ReturnType<typeof make>, over: Record<string, unknown> = {}, card = CARD) {
  const res = await h.put(req("PUT", body(over)), ctx(card));
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

const mailText = (i: number) => (JSON.parse(String(mails[i]!.init.body)) as { text: string }).text;
const tokenOf = (i: number) => new URL(mailText(i).match(/https:\S+confirm\S+/)![0]).searchParams.get("token")!;
const confirm = (h: ReturnType<typeof make>, token: string) =>
  h.confirm(new Request(`${APP}/api/alerts/confirm?token=${encodeURIComponent(token)}`));

beforeEach(async () => {
  sql = await testDb();
  skew = 0;
  mails = [];
  hooks = [];
  for (const card of [CARD, CARD2]) await insertCard(sql, { card, owner: OWNER });
});
afterEach(() => sql.close());

describe("alert settings access", () => {
  const routes = (h: ReturnType<typeof make>, o: { owner?: string | null } = {}, card = CARD) => [
    h.get(req("GET", undefined, o), ctx(card)),
    h.put(req("PUT", body(), o), ctx(card)),
    h.test(req("POST", undefined, o), ctx(card)),
    h.log(req("GET", undefined, o), ctx(card)),
  ];

  async function expectAll(responses: Promise<Response>[], status: number, error: string) {
    for (const res of await Promise.all(responses)) {
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error });
    }
  }

  it("answers 503 without a database or a usable secret", async () => {
    await expectAll(routes(make({ enabled: () => false })), 503, "no_database");
    for (const secret of [undefined, "short"]) {
      const h = make({ secret: () => secret });
      await expectAll([...routes(h), confirm(h, "x.y")], 503, "alerts_disabled");
    }
  });

  it("needs a session, then the card's owner", async () => {
    await expectAll(routes(make(), { owner: null }), 401, "unauthorized");
    await expectAll(routes(make(), { owner: "GOTHER" }), 403, "forbidden");
    expect(await getAlertSettings(sql, CARD)).toBeNull();
  });

  it("rejects a bad or unknown card and reports an unreadable chain", async () => {
    await expectAll(routes(make(), {}, "nope"), 400, "invalid_card");
    await expectAll(routes(make({ readCard: async () => null }), {}, UNINDEXED), 404, "unknown_card");
  });

  it("answers chain_unavailable and logs whether the database or the chain read failed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const down = make({
        readCard: async () => {
          throw new Error("rpc down");
        },
      });
      await expectAll(routes(down, {}, UNINDEXED), 503, "chain_unavailable");
      expect(error).toHaveBeenCalledTimes(4);
      expect(error).toHaveBeenCalledWith("alerts: chain read failed", { card: UNINDEXED, error: "rpc down" });
      error.mockClear();
      const noDb = make({
        sql: () => ({
          query: async () => {
            throw new Error("db down");
          },
        }),
      });
      await expectAll([noDb.get(req("GET"), ctx())], 503, "chain_unavailable");
      expect(error.mock.calls).toEqual([["alerts: database read failed", { card: CARD, error: "db down" }]]);
    } finally {
      error.mockRestore();
    }
  });

  it("rate limits per client", async () => {
    await expectAll(routes(make({ limiter: { take: () => false } })), 429, "rate_limited");
  });

  it("requires a JSON content type on put and test", async () => {
    const h = make();
    for (const type of ["text/plain", "application/x-www-form-urlencoded", null]) {
      for (const res of [
        await h.put(req("PUT", JSON.stringify(body({ email: MAIL })), { type }), ctx()),
        await h.test(req("POST", "x", { type }), ctx()),
      ]) {
        expect(res.status).toBe(415);
        expect(await res.json()).toEqual({ error: "unsupported_media_type" });
      }
    }
    expect(await getAlertSettings(sql, CARD)).toBeNull();
    const ok = await h.put(req("PUT", body(), { type: "application/json; charset=utf-8" }), ctx());
    expect(ok.status).toBe(200);
  });
});

describe("put and get", () => {
  it("returns the defaults before the first save", async () => {
    const res = await make().get(req("GET"), ctx());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      card: CARD,
      email: null,
      emailVerified: false,
      webhookUrl: null,
      thresholdUsdc: null,
      lowBalanceUsdc: null,
      onDenial: true,
      onBudget80: true,
    });
  });

  it("rejects a body that is not the documented shape", async () => {
    const h = make();
    for (const bad of ["{", "null", "[]", {}, { onDenial: "yes", onBudget80: true }, { onDenial: true }]) {
      const res = await h.put(req("PUT", bad), ctx());
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_body" });
    }
  });

  it.each([
    ["email", "invalid_email", ["x", "a@b", "a b@example.com", "a@@example.com", "a:b@example.com", `${"a".repeat(250)}@example.com`, 5]],
    ["webhookUrl", "invalid_webhook", ["nope", "ftp://hooks.example/x", "http://hooks.example/x", "https://u:p@hooks.example/x", `https://hooks.example/${"a".repeat(2048)}`, 5]],
    ["webhookUrl", "private_webhook", ["http://10.0.0.1/x", "http://localhost/x", "https://127.0.0.1/x", "https://[::1]/x"]],
    ["thresholdUsdc", "invalid_amount", ["0", "-1", "1.00000001", "1e3", "abc", "1000000000000.0000001", 5]],
    ["lowBalanceUsdc", "invalid_amount", ["0.0000000", " 1", "1."]],
  ])("validates %s → %s", async (field, error, values) => {
    const h = make();
    for (const value of values) {
      const res = await h.put(req("PUT", body({ [field]: value })), ctx());
      expect([value, res.status, await res.json()]).toEqual([value, 400, { error }]);
    }
    expect(await getAlertSettings(sql, CARD)).toBeNull();
  });

  it("allows http and private hosts only with allowLocal", async () => {
    const h = make({ allowLocal: true });
    for (const url of ["http://10.0.0.1/x", "http://localhost/x"]) expect((await put(h, { webhookUrl: url })).webhookUrl).toBe(url);
  });

  it("reports a webhook host whose lookup hangs as private_webhook", async () => {
    const h = make({ timeoutMs: 20, isPrivateHost: () => new Promise<boolean>(() => {}) });
    const res = await h.put(req("PUT", body({ webhookUrl: HOOK })), ctx());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "private_webhook" });
    expect(await getAlertSettings(sql, CARD)).toBeNull();
  });

  it("indexes a card on the first save when the database does not know it yet", async () => {
    const h = make();
    expect((await h.get(req("GET"), ctx(UNINDEXED))).status).toBe(200);
    expect((await h.put(req("PUT", body({ thresholdUsdc: "x" })), ctx(UNINDEXED))).status).toBe(400);
    expect((await h.put(req("PUT", body(), { owner: "GOTHER" }), ctx(UNINDEXED))).status).toBe(403);
    expect(await getCard(sql, UNINDEXED)).toBeNull();

    expect(await put(h, { thresholdUsdc: "5" }, UNINDEXED)).toMatchObject({ card: UNINDEXED, thresholdUsdc: "5" });
    expect(await getCard(sql, UNINDEXED)).toMatchObject({ owner: OWNER, label: "Research", tracked_by: "manual", backfilled_at: null });
    expect((await getAlertSettings(sql, UNINDEXED))!.owner).toBe(OWNER);
  });

  it("stores amounts as base units and returns decimal strings", async () => {
    const h = make();
    const view = await put(h, { thresholdUsdc: "1000000000000", lowBalanceUsdc: "0.0000001", onDenial: false });
    expect(view).toMatchObject({ thresholdUsdc: "1000000000000", lowBalanceUsdc: "0.0000001", onDenial: false, onBudget80: true });
    const row = (await getAlertSettings(sql, CARD))!;
    expect(row.thresholdAmount).toBe(10_000_000_000_000_000_000n);
    expect(row.lowBalance).toBe(1n);
    expect(row.owner).toBe(OWNER);
    // An omitted, null or empty field is cleared.
    expect(await put(h, { thresholdUsdc: "" })).toMatchObject({ thresholdUsdc: null, lowBalanceUsdc: null });
  });

  it("shows the webhook secret in the first PUT only", async () => {
    const h = make();
    const first = await put(h, { webhookUrl: HOOK });
    const { webhookSecret } = (await getAlertSettings(sql, CARD))!;
    expect(first.webhookSecret).toBe(webhookSecret);
    expect(await put(h, { webhookUrl: HOOK })).not.toHaveProperty("webhookSecret");
    expect(await put(h, { webhookUrl: `${HOOK}/2` })).not.toHaveProperty("webhookSecret");
    expect(await (await h.get(req("GET"), ctx())).text()).not.toContain(webhookSecret);
  });

  it("shows the secret again when a URL is first set after a save without one", async () => {
    const h = make();
    const first = await put(h);
    expect(first.webhookSecret).toEqual(expect.any(String));
    expect((await put(h, { webhookUrl: HOOK })).webhookSecret).toBe(first.webhookSecret);
    expect(await put(h, { webhookUrl: HOOK })).not.toHaveProperty("webhookSecret");
  });
});

describe("e-mail confirmation", () => {
  it("sends one mail per address change and confirms through the link", async () => {
    const h = make();
    expect(await put(h, { email: MAIL })).toMatchObject({ email: MAIL, emailVerified: false, confirmationSent: true });
    expect(await put(h, { email: MAIL })).toMatchObject({ confirmationSent: false });
    expect(mails).toHaveLength(1);
    const sent = JSON.parse(String(mails[0]!.init.body)) as { to: string; subject: string };
    expect(sent).toMatchObject({ to: MAIL, subject: "[Mooring] Confirm alert e-mail" });
    expect(mailText(0)).toContain(`${APP}/api/alerts/confirm?token=`);

    const res = await confirm(h, tokenOf(0));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${APP}/cards?alerts=confirmed`);
    expect((await getAlertSettings(sql, CARD))!.emailVerifiedAt).toBeInstanceOf(Date);
    expect(await put(h, { email: MAIL })).toMatchObject({ emailVerified: true });
    expect(await listAlertLog(sql, CARD, 20)).toEqual([expect.objectContaining({ kind: "confirm", channel: "email", status: "sent" })]);
  });

  it("rejects tampered, expired, foreign and outdated tokens", async () => {
    let at = Date.now();
    const h = make({ now: () => at });
    await put(h, { email: MAIL });
    const token = tokenOf(0);
    const [payload, mac] = token.split(".") as [string, string];
    const other = Buffer.from(`${CARD}|evil@example.com|${Math.floor(at / 1000) + 60}`).toString("base64url");
    const unprefixed = createHmac("sha256", SECRET).update(payload).digest("base64url");
    for (const bad of [`${other}.${mac}`, `${payload}.${mac.slice(0, -2)}`, `${payload}.${unprefixed}`, `${token}.x`, payload, ""]) {
      const res = await confirm(h, bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_token" });
    }
    at += 86_400_000;
    expect((await confirm(h, token)).status).toBe(400);
    at -= 86_400_000;
    await put(h, { email: "new@example.com" });
    expect((await confirm(h, token)).status).toBe(400);
    expect((await getAlertSettings(sql, CARD))!.emailVerifiedAt).toBeNull();
  });

  it("resends on request while the address is unconfirmed", async () => {
    const h = make();
    await put(h, { email: MAIL });
    expect(await put(h, { email: MAIL, resendConfirmation: true })).toMatchObject({ confirmationSent: true });
    await confirm(h, tokenOf(1));
    expect(await put(h, { email: MAIL, resendConfirmation: true })).toMatchObject({ confirmationSent: false });
    expect(mails).toHaveLength(2);
  });

  it("sends at most 3 mails per address per day, across cards and letter case", async () => {
    const h = make();
    await put(h, { email: MAIL });
    await put(h, { email: MAIL, resendConfirmation: true });
    await put(h, { email: MAIL.toUpperCase() }, CARD2);
    expect(await put(h, { email: MAIL, resendConfirmation: true })).toMatchObject({ confirmationSent: false, emailVerified: false });
    expect(mails).toHaveLength(3);
    expect(await put(h, { email: "other@example.com" })).toMatchObject({ confirmationSent: true });
    const tomorrow = make({ now: () => Date.now() + 90_000_000 });
    expect(await put(tomorrow, { email: MAIL })).toMatchObject({ confirmationSent: true });
  });

  it("saves without a mail key and claims nothing", async () => {
    const h = make({ resendApiKey: undefined });
    expect(await put(h, { email: MAIL })).toMatchObject({ email: MAIL, emailVerified: false, confirmationSent: false });
    expect(mails).toHaveLength(0);
    expect(await listAlertLog(sql, CARD, 20)).toEqual([]);
  });

  it("logs a failed send and still saves", async () => {
    const h = make({ send: { email: recorder(() => mails, () => new Response("nope", { status: 500 })), webhook: recorder(() => hooks) } });
    expect(await put(h, { email: MAIL })).toMatchObject({ email: MAIL, confirmationSent: false });
    expect(await listAlertLog(sql, CARD, 20)).toEqual([expect.objectContaining({ kind: "confirm", status: "failed" })]);
  });
});

describe("test alert and log", () => {
  const post = (h: ReturnType<typeof make>) => h.test(req("POST"), ctx());

  it("sends to each usable channel and reports the outcome", async () => {
    const h = make();
    await put(h, { email: MAIL, webhookUrl: HOOK });
    let res = await post(h);
    expect(res.status).toBe(200);
    // The address is not confirmed yet.
    expect(await res.json()).toEqual({ results: [{ channel: "webhook", status: "sent", detail: null }] });
    await confirm(h, tokenOf(0));
    res = await post(h);
    const { results } = (await res.json()) as { results: { channel: string }[] };
    expect(results.map((r) => r.channel).sort()).toEqual(["email", "webhook"]);
    expect(hooks).toHaveLength(2);
    expect(hooks[0]!.url).toBe(HOOK);
    expect(mails).toHaveLength(2);
  });

  it("answers an empty result when nothing is configured", async () => {
    const res = await post(make());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [] });
  });

  it("answers 429 on the sixth call of the day", async () => {
    const h = make();
    await put(h, { webhookUrl: HOOK });
    for (let i = 0; i < 5; i++) expect((await post(h)).status).toBe(200);
    const res = await post(h);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(hooks).toHaveLength(5);
  });

  it("keeps the timeout wording of a failed mail", async () => {
    const timeout = async () => {
      throw new DOMException("The operation timed out", "TimeoutError");
    };
    const h = make({ send: { email: timeout as typeof globalThis.fetch, webhook: recorder(() => hooks) } });
    await put(h, { email: MAIL });
    const { entries } = (await (await h.log(req("GET"), ctx())).json()) as { entries: unknown[] };
    expect(entries).toEqual([expect.objectContaining({ kind: "confirm", status: "failed", detail: "timeout" })]);
  });

  it("returns the last 20 rows, without the mail provider's error text", async () => {
    const h = make({
      send: {
        email: recorder(() => mails, () => new Response("account owner is admin@operator.example", { status: 403 })),
        webhook: recorder(() => hooks),
      },
    });
    for (let i = 0; i < 21; i++) {
      await sql.query(
        `insert into alert_log (card, kind, dedupe_key, channel, status, created_at)
         values ($1, 'denial', $2, 'webhook', 'sent', now() - interval '1 hour')`,
        [CARD, `k${i}`],
      );
    }
    await put(h, { email: MAIL });
    const res = await h.log(req("GET"), ctx());
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("operator");
    const { entries } = JSON.parse(text) as { entries: Record<string, unknown>[] };
    expect(entries).toHaveLength(20);
    expect(entries[0]).toEqual({
      id: expect.any(Number),
      kind: "confirm",
      channel: "email",
      status: "failed",
      detail: "HTTP 403",
      createdAt: expect.any(String),
    });
    const short = await h.log(req("GET", undefined, { url: `${APP}/x?limit=2` }), ctx());
    expect(((await short.json()) as { entries: unknown[] }).entries).toHaveLength(2);
  });
});
