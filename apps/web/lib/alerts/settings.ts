/**
 * The owner-only alert settings API (spec §2.4): settings, e-mail confirmation,
 * "send test" and the delivery log. Built from injected deps;
 * `lib/alerts/defaults.ts` does the production wiring.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import { formatUsdc } from "@mooring-live/x402-client";
import { StrKey } from "@stellar/stellar-sdk";

import { isJsonRequest } from "../auth/handlers";
import { usableSecret } from "../auth/session";
import { parseUsdc } from "../format/usdc";
import { hasDatabase, type SqlClient } from "../indexer/db";
import { getCard, insertCard } from "../indexer/store";
import type { AlertSettings } from "../indexer/types";
import { sendEmail } from "./email";
import { deliverAlert, withTimeout } from "./run";
import {
  countAlertsSince,
  countConfirmationsSince,
  getAlertSettings,
  listAlertLog,
  recordAlert,
  setEmailVerified,
  updateAlertStatus,
  upsertAlertSettings,
} from "./store";

const DAY_MS = 86_400_000;
const TOKEN_TTL_SECONDS = 86_400;
const CONFIRMATIONS_PER_DAY = 3;
const TESTS_PER_DAY = 5;
const LOG_ROWS = 20;
/** 1e12 USDC. */
const MAX_AMOUNT = 10n ** 19n;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"|]+@[^\s@<>()[\]\\,;:"|]+\.[^\s@<>()[\]\\,;:"|.]{2,}$/;

/** Owner and label of a card as the chain has them. */
export interface ChainCard {
  owner: string;
  label: string | null;
}

export interface AlertSettingsHandlerDeps {
  /** Resolved lazily so a missing DATABASE_URL yields 503, not a crash at import. */
  sql: () => SqlClient;
  /** Read per request so a missing secret yields 503. */
  secret: () => string | undefined;
  /** The signed-in owner of a request (session cookie), or null. */
  sessionOwner: (req: Request) => string | null;
  /** Reads a card the indexer does not know from the chain; null when it is not a Mooring card. */
  readCard: (card: string) => Promise<ChainCard | null>;
  /** The fetch per channel; `webhook` is the SSRF-guarded one in production. */
  send: { email: typeof globalThis.fetch; webhook: typeof globalThis.fetch };
  /** Without it no e-mail is sent. */
  resendApiKey?: string;
  from: string;
  /** True when the webhook host is private or does not resolve. */
  isPrivateHost: (url: URL) => Promise<boolean>;
  /** For the webhook host lookup on save. Default 5 s, as on delivery. */
  timeoutMs?: number;
  /** Allows http webhooks (local development only). */
  allowLocal: boolean;
  limiter: { take(key: string): boolean };
  appUrl: string;
  /** Unix milliseconds. */
  now?: () => number;
  enabled?: () => boolean;
  log?: (message: string, extra?: Record<string, unknown>) => void;
}

type Ctx = { params: Promise<Record<string, string>> | Record<string, string> };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

const rateLimited = () => json({ error: "rate_limited" }, 429, { "retry-after": "60" });

/** The settings as the owner sees them. The webhook secret is never part of it. */
function view(card: string, s: AlertSettings | null) {
  const amount = (v: bigint | null | undefined) => (v === null || v === undefined ? null : formatUsdc(v));
  return {
    card,
    email: s?.email ?? null,
    emailVerified: !!s?.emailVerifiedAt,
    webhookUrl: s?.webhookUrl ?? null,
    thresholdUsdc: amount(s?.thresholdAmount),
    lowBalanceUsdc: amount(s?.lowBalance),
    onDenial: s?.onDenial ?? true,
    onBudget80: s?.onBudget80 ?? true,
  };
}

/** The mail provider's error text can name the operator's account: the owner gets the status only. */
const publicDetail = (channel: string, detail: string | null): string | null =>
  channel === "email" && detail && detail !== "timeout" ? (/^HTTP \d+/.exec(detail)?.[0] ?? "send failed") : detail;

/** Prefixed so a confirmation MAC can never coincide with a session or challenge MAC. */
const confirmMac = (payload: string, secret: string): Buffer =>
  Buffer.from(createHmac("sha256", secret).update(`confirm|${payload}`).digest("base64url"));

function confirmToken(card: string, email: string, secret: string, nowMs: number): string {
  const exp = Math.floor(nowMs / 1000) + TOKEN_TTL_SECONDS;
  const payload = Buffer.from(`${card}|${email}|${exp}`).toString("base64url");
  return `${payload}.${confirmMac(payload, secret).toString()}`;
}

function readConfirmToken(token: string, secret: string, nowMs: number): { card: string; email: string } | null {
  const [payload, tag, ...rest] = token.split(".");
  if (!payload || !tag || rest.length) return null;
  const given = Buffer.from(tag);
  const expected = confirmMac(payload, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const [card, email, exp, ...extra] = Buffer.from(payload, "base64url").toString().split("|");
  if (!card || !email || extra.length || !(Number(exp) * 1000 > nowMs)) return null;
  return { card, email };
}

interface PutInput {
  email: string | null;
  webhookUrl: string | null;
  thresholdAmount: bigint | null;
  lowBalance: bigint | null;
  onDenial: boolean;
  onBudget80: boolean;
  resendConfirmation: boolean;
}

/** Omitted, null and "" all clear a field. */
const empty = (v: unknown): boolean => v === undefined || v === null || v === "";

/** `undefined` marks an invalid amount. */
function parseAmount(v: unknown): bigint | null | undefined {
  if (empty(v)) return null;
  const base = typeof v === "string" ? parseUsdc(v) : null;
  return base !== null && base > 0n && base <= MAX_AMOUNT ? base : undefined;
}

export function createAlertSettingsHandlers(deps: AlertSettingsHandlerDeps) {
  const enabled = deps.enabled ?? hasDatabase;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string, x?: unknown) => console.warn(m, x ?? ""));
  const appUrl = deps.appUrl.replace(/\/+$/, "");

  /** Feature switches and the per-IP limit; returns the secret when the request may go on. */
  function gate(req: Request): { secret: string } | Response {
    if (!enabled()) return json({ error: "no_database" }, 503);
    const secret = deps.secret();
    if (!usableSecret(secret)) return json({ error: "alerts_disabled" }, 503);
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    if (!deps.limiter.take(ip)) return rateLimited();
    return { secret };
  }

  /** A route on one card, for its signed-in owner only. */
  function ownerRoute(
    handle: (
      req: Request,
      /** `unindexed` is set when the card is on chain but has no `cards` row. */
      at: { card: string; owner: string; secret: string; sql: SqlClient; unindexed: ChainCard | null },
    ) => Promise<Response>,
    opts: { json?: boolean } = {},
  ) {
    return async (req: Request, ctx: Ctx): Promise<Response> => {
      const passed = gate(req);
      if (passed instanceof Response) return passed;
      if (opts.json && !isJsonRequest(req)) return json({ error: "unsupported_media_type" }, 415);
      const card = (await ctx.params).card ?? "";
      if (!StrKey.isValidContract(card)) return json({ error: "invalid_card" }, 400);
      const owner = deps.sessionOwner(req);
      if (!owner) return json({ error: "unauthorized" }, 401);
      const sql = deps.sql();
      const unavailable = (source: "database" | "chain", e: unknown) => {
        console.error(`alerts: ${source} read failed`, { card, error: e instanceof Error ? e.message : String(e) });
        return json({ error: "chain_unavailable" }, 503);
      };
      let actual: string | undefined;
      try {
        actual = (await getCard(sql, card))?.owner;
      } catch (e) {
        return unavailable("database", e);
      }
      let unindexed: ChainCard | null = null;
      if (!actual) {
        try {
          unindexed = await deps.readCard(card);
        } catch (e) {
          return unavailable("chain", e);
        }
        actual = unindexed?.owner;
      }
      if (!actual) return json({ error: "unknown_card" }, 404);
      if (actual !== owner) return json({ error: "forbidden" }, 403);
      return handle(req, { card, owner, secret: passed.secret, sql, unindexed });
    };
  }

  async function parsePut(req: Request): Promise<PutInput | { error: string }> {
    let b: Record<string, unknown>;
    try {
      b = (await req.json()) as Record<string, unknown>;
    } catch {
      return { error: "invalid_body" };
    }
    if (!b || typeof b !== "object" || typeof b.onDenial !== "boolean" || typeof b.onBudget80 !== "boolean") {
      return { error: "invalid_body" };
    }

    let email: string | null = null;
    if (!empty(b.email)) {
      if (typeof b.email !== "string" || b.email.length > 254 || !EMAIL_RE.test(b.email)) return { error: "invalid_email" };
      email = b.email;
    }

    let webhookUrl: string | null = null;
    if (!empty(b.webhookUrl)) {
      const raw = b.webhookUrl;
      if (typeof raw !== "string" || raw.length > 2048 || !URL.canParse(raw)) return { error: "invalid_webhook" };
      const url = new URL(raw);
      if (url.protocol !== "https:" && url.protocol !== "http:") return { error: "invalid_webhook" };
      if (url.username || url.password) return { error: "invalid_webhook" };
      // A host whose lookup hangs is unreachable, which is the same answer.
      const isPrivate = await withTimeout(deps.isPrivateHost(url), deps.timeoutMs ?? 5000).catch(() => true);
      if (isPrivate) return { error: "private_webhook" };
      if (url.protocol === "http:" && !deps.allowLocal) return { error: "invalid_webhook" };
      webhookUrl = raw;
    }

    const thresholdAmount = parseAmount(b.thresholdUsdc);
    const lowBalance = parseAmount(b.lowBalanceUsdc);
    if (thresholdAmount === undefined || lowBalance === undefined) return { error: "invalid_amount" };

    return {
      email,
      webhookUrl,
      thresholdAmount,
      lowBalance,
      onDenial: b.onDenial,
      onBudget80: b.onBudget80,
      resendConfirmation: b.resendConfirmation === true,
    };
  }

  /** True when the mail provider accepted the confirmation mail. Never throws. */
  async function sendConfirmation(sql: SqlClient, card: string, email: string, secret: string): Promise<boolean> {
    const apiKey = deps.resendApiKey;
    if (!apiKey) return false;
    try {
      const at = now();
      if ((await countConfirmationsSince(sql, email, new Date(at - DAY_MS))) >= CONFIRMATIONS_PER_DAY) return false;
      const key = { dedupeKey: `confirm:${card}:${email}:${at}`, channel: "email" as const };
      if (!(await recordAlert(sql, { ...key, card, kind: "confirm", status: "skipped" }))) return false;
      const link = `${appUrl}/api/alerts/confirm?token=${confirmToken(card, email, secret, at)}`;
      const intro = `Confirm this address to receive alerts for the Mooring card ${card}.`;
      const outro = "The link is valid for 24 hours. If you did not ask for this, ignore this mail.";
      const result = await sendEmail({
        apiKey,
        from: deps.from,
        to: email,
        subject: "[Mooring] Confirm alert e-mail",
        text: `${intro}\n\n${link}\n\n${outro}\n`,
        html: `<p>${intro}</p><p><a href="${link}">Confirm alert e-mail</a></p><p>${outro}</p>`,
        fetch: deps.send.email,
      });
      await updateAlertStatus(sql, { ...key, status: result.ok ? "sent" : "failed", detail: result.ok ? null : result.detail });
      return result.ok;
    } catch (e) {
      log("alerts: confirmation mail failed", { card, error: e instanceof Error ? e.message : String(e) });
      return false;
    }
  }

  return {
    /** GET /api/cards/:card/alerts */
    get: ownerRoute(async (_req, { card, sql }) => json(view(card, await getAlertSettings(sql, card)))),

    /** PUT /api/cards/:card/alerts — replaces the settings. */
    put: ownerRoute(
      async (req, { card, owner, secret, sql, unindexed }) => {
        const input = await parsePut(req);
        if ("error" in input) return json(input, 400);
        // `alert_settings.card` references `cards`; the row is what `track` would insert.
        if (unindexed) await insertCard(sql, { card, owner, trackedBy: "manual", label: unindexed.label });
        const before = await getAlertSettings(sql, card);
        const { resendConfirmation, ...fields } = input;
        const saved = await upsertAlertSettings(sql, { card, owner, ...fields });

        const due =
          !!saved.email && !saved.emailVerifiedAt && (saved.email !== before?.email || resendConfirmation);
        const confirmationSent = due && (await sendConfirmation(sql, card, saved.email!, secret));
        // Shown once: on the first save, and when a webhook URL is first set.
        const reveal = !before?.webhookSecret || (!before.webhookUrl && !!saved.webhookUrl);
        return json({
          ...view(card, saved),
          confirmationSent,
          ...(reveal ? { webhookSecret: saved.webhookSecret } : {}),
        });
      },
      { json: true },
    ),

    /** POST /api/cards/:card/alerts/test — one test alert to every usable channel. */
    test: ownerRoute(
      async (_req, { card, sql }) => {
        const settings = await getAlertSettings(sql, card);
        if (!settings) return json({ results: [] });
        const at = now();
        if ((await countAlertsSince(sql, card, "test", new Date(at - DAY_MS))) >= TESTS_PER_DAY) return rateLimited();
        const dedupeKey = `test:${card}:${at}`;
        const label = (await getCard(sql, card))?.label || null;
        await deliverAlert(
          {
            sql,
            fetch: deps.send.email,
            webhookFetch: deps.send.webhook,
            resendApiKey: deps.resendApiKey,
            from: deps.from,
            appUrl,
            now,
            log,
          },
          settings,
          { kind: "test", dedupeKey, card, data: { ts: new Date(at).toISOString() } },
          label,
        );
        const rows = (await listAlertLog(sql, card, LOG_ROWS)).filter((r) => r.dedupeKey === dedupeKey);
        return json({
          results: rows.map((r) => ({ channel: r.channel, status: r.status, detail: publicDetail(r.channel, r.detail) })),
        });
      },
      { json: true },
    ),

    /** GET /api/cards/:card/alerts/log?limit=20 — newest first. */
    log: ownerRoute(async (req, { card, sql }) => {
      const asked = Number(new URL(req.url).searchParams.get("limit") ?? LOG_ROWS);
      const limit = Number.isInteger(asked) && asked > 0 ? Math.min(asked, LOG_ROWS) : LOG_ROWS;
      const rows = await listAlertLog(sql, card, limit);
      return json({
        entries: rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          channel: r.channel,
          status: r.status,
          detail: publicDetail(r.channel, r.detail),
          createdAt: r.createdAt.toISOString(),
        })),
      });
    }),

    /** GET /api/alerts/confirm?token= — the link in the confirmation mail; no session. */
    async confirm(req: Request): Promise<Response> {
      const passed = gate(req);
      if (passed instanceof Response) return passed;
      const token = new URL(req.url).searchParams.get("token") ?? "";
      const claim = readConfirmToken(token, passed.secret, now());
      if (!claim || !(await setEmailVerified(deps.sql(), claim.card, claim.email))) {
        return json({ error: "invalid_token" }, 400);
      }
      return new Response(null, {
        status: 302,
        headers: { location: `${appUrl}/cards?alerts=confirmed`, "cache-control": "no-store", "referrer-policy": "no-referrer" },
      });
    },
  };
}

export type AlertSettingsHandlers = ReturnType<typeof createAlertSettingsHandlers>;
