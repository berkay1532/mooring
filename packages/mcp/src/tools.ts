import {
  CardPolicyDenied,
  GuardDenied,
  PaymentError,
  explainDenial,
  type CardInfo,
  type Explanation,
  type Guard,
  type PayResult,
  type Receipt,
  type pay,
} from "@mooring-live/x402-client";
import type { appendReceipt, readReceipts } from "@mooring-live/x402-client/node";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { z } from "zod";
import type { McpConfig } from "./config.js";
import { isoFromUnix, usdc } from "./format.js";

/** The default RPC on testnet; pubnet has none, so its config requires one. */
const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
const DIRECTORY_TIMEOUT_MS = 10_000;
const RECENT_RECEIPTS = 5;
/** Longest response body `pay` hands to the agent, in characters. */
const BODY_MAX = 16_384;
/** How long `pay` waits for the whole body once the seller has answered. */
const BODY_TIMEOUT_MS = 10_000;
const STATE_NAMES = ["active", "frozen", "cancelled"] as const;
const PROTOCOLS = ["x402", "mpp"] as const;
const KINDS = ["http", "mcp"] as const;
const METHODS = ["GET", "POST"] as const;

export const ListServicesArgs = z.object({
  query: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(20),
});
export type ListServicesArgs = z.input<typeof ListServicesArgs>;

export const PayArgs = z.object({
  url: z.string(),
  method: z.enum(METHODS).default("GET"),
  body: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
});
export type PayArgs = z.input<typeof PayArgs>;

const Service = z.object({
  name: z.string(),
  url: z.string(),
  host: z.string(),
  /** USDC per request. */
  price: z.string(),
  protocol: z.enum(PROTOCOLS),
  payTo: z.string(),
  kind: z.enum(KINDS),
  method: z.enum(METHODS).optional(),
  /** On the card's on-chain allowlist; absent when the allowlist cannot be read. */
  allowed: z.boolean().optional(),
  source: z.string(),
  /** False for MCP entries, which `pay` cannot call. */
  payable: z.boolean(),
});

export const ListServicesOut = z.object({ services: z.array(Service), note: z.string().optional() });
export type ListServicesOut = z.infer<typeof ListServicesOut>;

const amountOrNull = z.string().nullable();

export const CardStatusOut = z.object({
  card: z.string(),
  label: z.string(),
  network: z.string(),
  state: z.enum(STATE_NAMES),
  expiresAt: z.string().nullable(),
  balance: z.string(),
  period: z.object({
    budget: z.string(),
    spent: z.string(),
    remaining: z.string(),
    resetsAt: z.string().nullable(),
  }),
  maxPerTx: z.string(),
  merchants: z.array(z.object({ payTo: z.string(), name: z.string().optional() })),
  guard: z.object({
    stopped: z.boolean(),
    dailyCap: amountOrNull,
    dailySpent: z.string(),
    totalCap: amountOrNull,
    totalSpent: z.string(),
    maxPerTx: amountOrNull,
  }),
  recentReceipts: z.array(
    z.object({
      id: z.string(),
      ts: z.string(),
      status: z.enum(["settled", "denied", "failed"]),
      amount: z.string(),
      payTo: z.string(),
      url: z.string().optional(),
      txHash: z.string().optional(),
      reason: z.string().optional(),
    }),
  ),
  appUrl: z.string(),
});
export type CardStatusOut = z.infer<typeof CardStatusOut>;

export const PayOut = z.object({
  protocol: z.enum([...PROTOCOLS, "none"]),
  /** USDC; the settlement fields are absent when nothing was paid (`protocol: "none"`). */
  amount: z.string().optional(),
  payTo: z.string().optional(),
  txHash: z.string().optional(),
  status: z.number().int(),
  contentType: z.string().nullable(),
  body: z.string(),
  truncated: z.boolean().optional(),
  receiptId: z.string().optional(),
});
export type PayOut = z.infer<typeof PayOut>;

/** The fields read from a `GET /api/directory` entry. */
const DirectoryItem = z.object({
  name: z.string(),
  url: z.string(),
  host: z.string(),
  amount: z.string().regex(/^\d+$/),
  protocol: z.enum(PROTOCOLS),
  payTo: z.string(),
  kind: z.enum(KINDS),
  method: z.enum(METHODS).optional(),
  source: z.string(),
  tags: z.array(z.string()).default([]),
});
type DirectoryItem = z.infer<typeof DirectoryItem>;
const Directory = z.object({ items: z.array(z.unknown()) });

export type ToolDeps = {
  config: McpConfig;
  fetch: typeof fetch;
  readCardInfo(rpcUrl: string, networkPassphrase: string, card: string): Promise<CardInfo>;
  readMerchants(rpcUrl: string, networkPassphrase: string, card: string): Promise<string[]>;
  guard: Guard;
  readReceipts: typeof readReceipts;
  appendReceipt: typeof appendReceipt;
  pay: typeof pay;
  now?: () => number;
};

export type ToolResult<T> =
  | { ok: true; data: T }
  | { ok: false; denial: Explanation }
  | { ok: false; error: "transport" | "config"; message: string };

/** The tools' behaviour, apart from the MCP protocol: every dependency is passed in. */
export function createMooringTools(deps: ToolDeps) {
  const { config } = deps;
  const rpcUrl = config.rpcUrl ?? TESTNET_RPC_URL;
  const passphrase = config.network === "stellar:pubnet" ? Networks.PUBLIC : Networks.TESTNET;

  /** Takes the agent secret and the RPC URL (which may carry an API key) out of a text. */
  function scrub(text: string): string {
    let out = text;
    if (config.agentSecret) out = out.replaceAll(config.agentSecret, "[agent secret]");
    if (config.rpcUrl) out = out.replaceAll(config.rpcUrl, "[rpc url]");
    return out;
  }

  function failure(error: "transport" | "config", err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false as const, error, message: scrub(message).split("\n")[0]! };
  }

  /**
   * The directory for the card's network: its readable entries and how many it
   * sent; `null` when it cannot be read.
   */
  async function readDirectory(): Promise<{ items: DirectoryItem[]; sent: number } | null> {
    try {
      const res = await deps.fetch(`${config.appUrl}/api/directory?network=${encodeURIComponent(config.network)}`, {
        signal: AbortSignal.timeout(DIRECTORY_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const { items } = Directory.parse(await res.json());
      const readable = items.flatMap((item) => {
        const parsed = DirectoryItem.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      });
      return { items: readable, sent: items.length };
    } catch {
      return null;
    }
  }

  async function listServices(args: ListServicesArgs): Promise<ToolResult<ListServicesOut>> {
    const { query, limit } = ListServicesArgs.parse(args);
    const directory = await readDirectory();
    if (!directory?.items.length) {
      const note = !directory
        ? `The service directory at ${config.appUrl} could not be read; try again later.`
        : directory.sent > 0
          ? "The directory answered in a shape this version does not understand"
          : `The directory lists no payable services on ${config.network}.`;
      return { ok: true, data: { services: [], note } };
    }
    const allowlist = await deps.readMerchants(rpcUrl, passphrase, config.card).catch(() => null);
    const needle = query?.trim().toLowerCase() ?? "";
    const services = directory.items
      .filter((item) => [item.name, item.host, ...item.tags].some((s) => s.toLowerCase().includes(needle)))
      .slice(0, limit)
      .map((item) => ({
        name: item.name,
        url: item.url,
        host: item.host,
        price: usdc(item.amount),
        protocol: item.protocol,
        payTo: item.payTo,
        kind: item.kind,
        ...(item.method && { method: item.method }),
        ...(allowlist && { allowed: allowlist.includes(item.payTo) }),
        source: item.source,
        payable: item.kind !== "mcp",
      }));
    const note = needle && !services.length ? `No service matches "${query!.trim()}"` : undefined;
    return { ok: true, data: { services, ...(note && { note }) } };
  }

  /** The last few receipts, newest first, without their signatures. */
  function recentReceipts(): CardStatusOut["recentReceipts"] {
    return deps
      .readReceipts(config.stateDir, { card: config.card })
      .sort((a: Receipt, b: Receipt) => b.ts.localeCompare(a.ts))
      .slice(0, RECENT_RECEIPTS)
      .map((r) => ({
        id: r.id,
        ts: r.ts,
        status: r.status,
        amount: usdc(r.amount),
        payTo: r.payTo,
        ...(r.url && { url: r.url }),
        ...(r.txHash && { txHash: r.txHash }),
        ...(r.reason && { reason: scrub(r.reason) }),
      }));
  }

  async function cardStatus(): Promise<ToolResult<CardStatusOut>> {
    let info: CardInfo;
    let merchants: string[];
    let directory: Awaited<ReturnType<typeof readDirectory>>;
    try {
      [info, merchants, directory] = await Promise.all([
        deps.readCardInfo(rpcUrl, passphrase, config.card),
        deps.readMerchants(rpcUrl, passphrase, config.card),
        // Never rejects; read here so its timeout does not come after the chain's time.
        readDirectory(),
      ]);
    } catch (err) {
      return failure("transport", err);
    }
    const names = new Map(directory?.items.map((item) => [item.payTo, item.name]));
    try {
      const guard = await deps.guard.snapshot(config.card);
      const cap = (value: string | undefined) => (value === undefined ? null : usdc(value));
      return {
        ok: true,
        data: {
          card: config.card,
          label: info.label,
          network: config.network,
          state: STATE_NAMES[info.state],
          expiresAt: isoFromUnix(info.policy.expiry),
          balance: usdc(info.balance),
          period: {
            budget: usdc(info.policy.period_amount),
            spent: usdc(info.period.spent),
            remaining: usdc(info.remaining),
            resetsAt: isoFromUnix(info.period.start + info.policy.period_duration),
          },
          maxPerTx: usdc(info.policy.max_per_tx),
          merchants: merchants.map((payTo) => {
            const name = names.get(payTo);
            return name === undefined ? { payTo } : { payTo, name };
          }),
          guard: {
            stopped: guard.stopped,
            dailyCap: cap(guard.caps.dailyCap),
            dailySpent: usdc(guard.daily),
            totalCap: cap(guard.caps.totalCap),
            totalSpent: usdc(guard.total),
            maxPerTx: cap(guard.caps.maxPerTx),
          },
          recentReceipts: recentReceipts(),
          appUrl: config.appUrl,
        },
      };
    } catch (err) {
      // The guard state or the receipt ledger on this machine cannot be read.
      return failure("config", err);
    }
  }

  /**
   * The explanation of a refused payment. The secret and the RPC URL are taken
   * out of the error's detail first: `explainDenial` cuts it, and half a URL
   * would no longer be recognised.
   */
  function refusal(err: GuardDenied | CardPolicyDenied | PaymentError) {
    const detail = err.detail === undefined ? undefined : scrub(err.detail);
    const clean =
      err instanceof PaymentError
        ? new PaymentError({ kind: err.kind, transaction: err.transaction, detail })
        : err instanceof GuardDenied
          ? new GuardDenied(err.reason, { card: err.card, attempted: err.attempted, limit: err.limit, detail })
          : new CardPolicyDenied(err.reason, err.stage, {
              contractError: err.contractError,
              detail,
              merchant: err.merchant,
              card: err.card,
              appUrl: err.appUrl,
            });
    return { ok: false as const, denial: explainDenial(clean) };
  }

  /**
   * The body as text, read no further than `BODY_MAX` and no longer than
   * `BODY_TIMEOUT_MS`. A body that fails or stalls must not hide a made
   * payment, so what arrived is returned, marked as truncated.
   */
  async function readBody(response: Response): Promise<{ body: string; truncated: boolean }> {
    let body = "";
    let complete = false;
    let failed = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(resolve, BODY_TIMEOUT_MS, null);
    });
    try {
      const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
      complete = !reader;
      while (reader && body.length <= BODY_MAX) {
        const chunk = await Promise.race([reader.read(), deadline]);
        if (chunk === null) break;
        if (chunk.done) {
          complete = true;
          break;
        }
        body += chunk.value;
      }
      // Not awaited: a stalled source may never finish cancelling.
      if (!complete) reader?.cancel().catch(() => {});
    } catch (err) {
      failed = `\n[the rest of the body could not be read: ${scrub(err instanceof Error ? err.message : String(err))}]`;
    } finally {
      clearTimeout(timer);
    }
    const text = body + failed;
    return { body: text.slice(0, BODY_MAX), truncated: !complete || text.length > BODY_MAX };
  }

  async function payOutput({ response, protocol, settlement, receipt }: PayResult): Promise<PayOut> {
    // A seller may settle without reporting it; the receipt still names the terms.
    const paid = settlement ?? receipt;
    const txHash = settlement?.txHash || receipt?.txHash;
    return {
      protocol,
      ...(paid && { amount: usdc(paid.amount), payTo: paid.payTo }),
      ...(txHash && { txHash }),
      status: response.status,
      contentType: response.headers.get("content-type"),
      ...(await readBody(response)),
      ...(receipt && { receiptId: receipt.id }),
    };
  }

  async function payService(args: PayArgs): Promise<ToolResult<PayOut>> {
    const { url, method, body, headers } = PayArgs.parse(args);
    // The configuration enforces this too; no payment path relies on that alone.
    if (config.network === "stellar:pubnet") {
      if (!config.allowPubnet) return { ok: false, denial: explainDenial({ code: "pubnet_locked" }) };
      if (!config.rpcUrl) return { ok: false, denial: explainDenial({ code: "rpc_required" }) };
    }
    if (!config.agentSecret) {
      return failure("config", new Error("MOORING_AGENT_SECRET is not set, so this server cannot pay."));
    }
    let agent: Keypair;
    try {
      agent = Keypair.fromSecret(config.agentSecret);
    } catch {
      return failure("config", new Error("MOORING_AGENT_SECRET is not a Stellar secret key (S...)"));
    }
    try {
      const result = await deps.pay(
        url,
        { method, ...(body !== undefined && { body }), ...(headers && { headers }) },
        {
          card: config.card,
          agent,
          network: config.network,
          rpcUrl,
          appUrl: config.appUrl,
          guard: deps.guard,
          report: config.reportDenials ? { url: config.appUrl } : false,
          onReceipt: (r) => {
            try {
              deps.appendReceipt(config.stateDir, r);
            } catch (err) {
              console.error(scrub(`mooring-mcp: receipt ${r.id} was not saved: ${String(err)}`));
            }
          },
        },
      );
      return { ok: true, data: await payOutput(result) };
    } catch (err) {
      if (err instanceof GuardDenied || err instanceof CardPolicyDenied || err instanceof PaymentError) {
        return refusal(err);
      }
      return failure("transport", err);
    }
  }

  function explain(args: { code?: string; text?: string }): ToolResult<Explanation> {
    const text = args.text === undefined ? undefined : scrub(args.text);
    if (args.code) {
      return {
        ok: true,
        data: explainDenial({ code: args.code, card: config.card, appUrl: config.appUrl, detail: text }),
      };
    }
    if (text) return { ok: true, data: explainDenial(new Error(text)) };
    return { ok: false, error: "config", message: "Pass a denial code or the error text." };
  }

  return { listServices, cardStatus, pay: payService, explainDenial: explain };
}
