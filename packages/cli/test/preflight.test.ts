import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair, nativeToScVal } from "@stellar/stellar-sdk";
import { USDC_BY_NETWORK, resolveNetwork } from "@mooring-live/x402-client";
import { authFailureEvents } from "../../x402-client/test/fixtures/events.js";
import { buildProgram } from "../src/index.js";
import { realPreflightDeps, renderPreflight, runPreflight, type PreflightDeps } from "../src/preflight.js";

const CARD = "CAJPWJBFBM6WMYZBRURA7VW3GKSLMHTHIIZIRFVFKUSAPWX4526YAHCJ";
const MERCHANT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const AGENT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const TESTNET = resolveNetwork({}, {});
const PUBNET_RPC = "https://rpc.example/v1/provider-key";
const PUBNET = resolveNetwork({ network: "stellar:pubnet", allowPubnet: true, rpcUrl: PUBNET_RPC }, {});
const FACILITATOR = "https://facilitator.example";

const INFO = {
  owner: MERCHANT,
  signer: AGENT.rawPublicKey(),
  token: USDC_BY_NETWORK["stellar:testnet"],
  label: "ops",
  policy: { period_amount: 50_000_000n, period_duration: 86_400n, max_per_tx: 10_000_000n, expiry: 4_000_000_000n },
  state: 0 as const,
  period: { start: 0n, spent: 0n },
  remaining: 50_000_000n,
  balance: 50_000_000n,
  allow_count: 1,
};

const refusal = (code: number) =>
  `HostError: Error(Auth, InvalidAction)\n["failed account authentication with error", ${CARD}, Error(Contract, #${code})]`;

/** The same verdict as the testnet RPC reports it today: a bare `error`, the card's code only in the events. */
const refusalInEvents = (code: number) => ({
  error: "HostError: Error(Auth, InvalidAction)",
  events: authFailureEvents(CARD, code),
});

const success = (minResourceFee: string, retval: unknown = null) => ({
  transactionData: {},
  minResourceFee,
  result: { auth: [], retval: nativeToScVal(retval) },
});

const supported = () =>
  Response.json({
    kinds: [
      { x402Version: 2, scheme: "exact", network: "stellar:testnet" },
      { x402Version: 2, scheme: "exact", network: "stellar:pubnet" },
    ],
  });

/**
 * Deps over a healthy network. `calls` lists the flow's steps in order; the
 * signed transfer's simulation answers with `enforcing`.
 */
function fake(over: { enforcing?: unknown; deps?: Partial<PreflightDeps>; rpc?: Record<string, unknown> } = {}) {
  const calls: string[] = [];
  let signed = false;
  const transfer = {
    built: { transfer: true },
    simulation: success("30000"),
    needsNonInvokerSigningBy: () => (signed ? [] : [CARD]),
  };
  const simulateTransaction = vi.fn(async (tx: unknown) => {
    if (tx === transfer.built) {
      calls.push(signed ? "simulate signed" : "simulate unsigned");
      return over.enforcing ?? success("33826");
    }
    const bytes = Buffer.from((tx as { toXDR(): string }).toXDR(), "base64");
    if (bytes.includes("decimals")) return success("1", 7);
    if (bytes.includes("symbol")) return success("1", "USDC");
    if (bytes.includes("name")) return success("1", "USDC:GISSUER");
    throw new Error("unexpected call");
  });
  const spies = {
    rpc: {
      getHealth: vi.fn(async () => ({ status: "healthy" })),
      getLatestLedger: vi.fn(async () => ({ sequence: 1000, protocolVersion: "30" })),
      getFeeStats: vi.fn(async () => ({ sorobanInclusionFee: { p50: "100", p90: "200", max: "5000", p10: "100" } })),
      simulateTransaction,
      ...over.rpc,
    },
    fetch: vi.fn(async (_url: unknown, _init?: RequestInit) => supported()),
    readCardInfo: vi.fn(async () => INFO),
    readMerchants: vi.fn(async (): Promise<string[]> => [MERCHANT]),
    buildCardTransfer: vi.fn(async () => {
      calls.push("build");
      return transfer;
    }),
    signCardAuthEntries: vi.fn(async () => {
      calls.push("sign");
      signed = true;
    }),
    now: () => 1_800_000_000_000,
  };
  return { deps: { ...spies, ...over.deps } as unknown as PreflightDeps, spies, calls };
}

const base = { network: TESTNET, facilitatorUrl: FACILITATOR };
const flow = { ...base, card: CARD, merchant: MERCHANT, amount: "0.001" };

describe("runPreflight", () => {
  it("reports chain, asset, facilitator and an enforcing flow when an agent is given", async () => {
    const { deps, spies, calls } = fake();
    const report = await runPreflight({ ...flow, agent: AGENT }, deps);
    expect(report).toEqual({
      network: "stellar:testnet",
      chain: { ok: true, latestLedger: 1000, protocolVersion: "30", inclusionFee: { p50: "100", p90: "200", max: "5000" } },
      asset: { address: USDC_BY_NETWORK["stellar:testnet"], name: "USDC:GISSUER", symbol: "USDC", decimals: 7, ok: true },
      facilitator: { url: FACILITATOR, ok: true, reachable: true, status: 200, kinds: ["exact (x402 v2)"], latencyMs: 0 },
      flow: {
        mode: "enforcing",
        precheck: null,
        signers: [CARD],
        minResourceFee: "33826",
        feeEstimateStroops: "33926",
        feeEstimateXlm: "0.0033926",
      },
      ok: true,
    });
    expect(calls).toEqual(["build", "sign", "simulate signed"]);
    expect(spies.buildCardTransfer).toHaveBeenCalledWith({
      asset: TESTNET.usdc,
      from: CARD,
      to: MERCHANT,
      amount: 10_000n,
      rpcUrl: TESTNET.rpcUrl,
      passphrase: TESTNET.passphrase,
    });
    const [, card, agent, expiration] = spies.signCardAuthEntries.mock.calls[0] as unknown as [unknown, string, Keypair, number];
    expect([card, agent]).toEqual([CARD, AGENT]);
    expect(expiration).toBeGreaterThan(1000);
    expect(expiration).toBeLessThanOrEqual(1020);
  });

  it("never submits: a sendTransaction on the RPC is not called", async () => {
    const sendTransaction = vi.fn();
    const { deps } = fake({ rpc: { sendTransaction } });
    expect((await runPreflight({ ...flow, agent: AGENT }, deps)).ok).toBe(true);
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("labels the flow unsigned without an agent key, and signs nothing", async () => {
    const { deps, calls } = fake();
    const report = await runPreflight(flow, deps);
    expect(report.flow).toMatchObject({ mode: "unsigned", minResourceFee: "30000", signers: [CARD] });
    // The unsigned nonce is priced at its longest lifetime, so this figure is no fee estimate.
    expect(report.flow!.feeEstimateStroops).toBeUndefined();
    expect(report.flow!.note).toContain("unsigned simulation: no fee estimate");
    expect(calls).toEqual(["build"]);
  });

  it("reports the card's refusal without failing", async () => {
    const { deps, spies } = fake({ enforcing: { error: refusal(6) } });
    spies.readMerchants.mockResolvedValue([]);
    const report = await runPreflight({ ...flow, agent: AGENT }, deps);
    expect(report.flow).toMatchObject({ mode: "enforcing", precheck: "not_allowlisted", refusal: { code: "not_allowlisted", stage: "simulate" } });
    expect(report.flow!.minResourceFee).toBeUndefined();
    expect(report.ok).toBe(true);
  });

  it("reads the card's refusal from the diagnostic events when the error text does not name it", async () => {
    const { deps } = fake({ enforcing: refusalInEvents(1) });
    const report = await runPreflight({ ...flow, agent: AGENT }, deps);
    expect(report.flow).toMatchObject({ precheck: null, refusal: { code: "bad_signature", stage: "simulate" } });
    expect(report.flow!.error).toBeUndefined();
    expect(report.ok).toBe(true);
  });

  it("reports a transfer the card's balance cannot cover as a refusal", async () => {
    const { deps } = fake({
      deps: {
        readCardInfo: async () => ({ ...INFO, balance: 0n }),
        buildCardTransfer: async () => {
          throw new Error("Stellar simulation failed: HostError: Error(Contract, #10)");
        },
      },
    });
    const report = await runPreflight(flow, deps);
    expect(report.flow).toMatchObject({ precheck: "insufficient_balance", refusal: { code: "insufficient_balance" } });
    expect(report.ok).toBe(true);
  });

  it.each([
    ["an enforcing simulation that fails outside the card", { enforcing: { error: "HostError: Error(Budget, ExceededLimit)" } }, "0.001"],
    ["a card that cannot be read", { deps: { readCardInfo: async () => Promise.reject(new Error("no such card")) } }, "0.001"],
    ["an amount that is not decimal USDC", {}, "abc"],
  ])("fails on %s", async (_name, over, amount) => {
    const { deps } = fake(over);
    const report = await runPreflight({ ...flow, amount, agent: AGENT }, deps);
    expect(report.flow!.error).toBeTruthy();
    expect(report.flow!.refusal).toBeUndefined();
    expect(report.ok).toBe(false);
  });

  it("reads the card but skips the transfer without --merchant and --amount", async () => {
    const { deps, spies } = fake();
    const report = await runPreflight({ ...base, card: CARD }, deps);
    expect(spies.readCardInfo).toHaveBeenCalled();
    expect(spies.buildCardTransfer).not.toHaveBeenCalled();
    expect(report.flow).toMatchObject({ mode: "skipped" });
    expect(report.flow!.note).toContain("--merchant and --amount");
  });

  it("skips the flow on pubnet without a card and quotes the testnet fees", async () => {
    const { deps, spies } = fake();
    const report = await runPreflight({ ...base, network: PUBNET }, deps);
    expect(report.asset.address).toBe(USDC_BY_NETWORK["stellar:pubnet"]);
    expect(report.flow!.mode).toBe("skipped");
    expect(report.flow!.note).toContain("no Mooring card on pubnet (factory not deployed); flow check skipped");
    expect(report.flow!.note).toContain("33 926");
    expect(report.flow!.note).toContain("49 380");
    expect(spies.readCardInfo).not.toHaveBeenCalled();
    expect(report.ok).toBe(true);
  });

  it("counts a facilitator 401 as reachable", async () => {
    const { deps } = fake({ deps: { fetch: async () => Response.json({ success: false, code: 401 }, { status: 401 }) } });
    const report = await runPreflight(base, deps);
    expect(report.facilitator).toMatchObject({ ok: true, reachable: true, status: 401, note: "API key required" });
    expect(report.ok).toBe(true);
  });

  const OZ = TESTNET.facilitatorUrl;
  const authorizationOf = (spies: ReturnType<typeof fake>["spies"]) =>
    new Headers(spies.fetch.mock.calls[0]![1]!.headers).get("authorization");

  it("sends the API key as a Bearer to the network's facilitator and never reports it", async () => {
    const { deps, spies } = fake();
    const report = await runPreflight({ ...base, facilitatorUrl: `${OZ}/`, ozApiKey: "test-key" }, deps);
    expect(spies.fetch.mock.calls[0]![0]).toBe(`${OZ}/supported`);
    expect(authorizationOf(spies)).toBe("Bearer test-key");
    expect(report.facilitator.note).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("test-key");
  });

  it.each([
    FACILITATOR,
    "http://channels.openzeppelin.com/x402",
    "https://channels.openzeppelin.com.example/x402",
    "https://channels.openzeppelin.com:8443/x402",
  ])("does not send the API key to a custom facilitator: %s", async (facilitatorUrl) => {
    const { deps, spies } = fake();
    const report = await runPreflight({ ...base, facilitatorUrl, ozApiKey: "test-key" }, deps);
    expect(spies.fetch.mock.calls[0]![0]).toBe(`${facilitatorUrl}/supported`);
    expect(authorizationOf(spies)).toBeNull();
    expect(report.facilitator).toMatchObject({ ok: true, note: "custom facilitator: API key not sent" });
    expect(renderPreflight(report)).toContain("Note: custom facilitator: API key not sent");
  });

  it("keeps the facilitator's own note next to the withheld key's", async () => {
    const { deps } = fake({ deps: { fetch: async () => new Response("", { status: 401 }) } });
    const report = await runPreflight({ ...base, ozApiKey: "test-key" }, deps);
    expect(report.facilitator.note).toBe("API key required; custom facilitator: API key not sent");
  });

  it("takes the API key out of a facilitator error", async () => {
    const fetchFn = async () => Promise.reject(new Error(`${"x".repeat(290)} invalid header: Bearer test-api-key`));
    const { deps } = fake({ deps: { fetch: fetchFn } });
    const report = await runPreflight({ ...base, facilitatorUrl: OZ, ozApiKey: "test-api-key" }, deps);
    expect(report.facilitator.ok).toBe(false);
    expect(JSON.stringify(report)).not.toMatch(/test-/);
    const short = fake({ deps: { fetch: async () => Promise.reject(new Error("bad header Bearer test-api-key")) } });
    const { facilitator } = await runPreflight({ ...base, facilitatorUrl: OZ, ozApiKey: "test-api-key" }, short.deps);
    expect(facilitator.note).toBe("bad header Bearer [api key]");
  });

  it("warns that --merchant and --amount do nothing without --card", async () => {
    for (const given of [{ merchant: MERCHANT }, { amount: "0.001" }]) {
      const report = await runPreflight({ ...base, ...given }, fake().deps);
      expect(report.warnings).toEqual([expect.stringContaining("without --card")]);
      expect(report.ok).toBe(true);
      expect(renderPreflight(report)).toContain("## Warnings");
    }
    expect((await runPreflight(flow, fake().deps)).warnings).toBeUndefined();
    expect((await runPreflight(base, fake().deps)).warnings).toBeUndefined();
  });

  it("tolerates a /supported body of another shape", async () => {
    const { deps } = fake({ deps: { fetch: async () => new Response("hello") } });
    const { facilitator } = await runPreflight(base, deps);
    expect(facilitator).toMatchObject({ ok: true, status: 200, kinds: [] });
    expect(facilitator.note).toContain("no kinds listed for stellar:testnet");
  });

  it.each([
    ["a 500", async () => new Response("", { status: 500 }), true, 500],
    ["a network error", async () => Promise.reject(new Error("ECONNREFUSED")), false, null],
  ])("fails the facilitator section on %s", async (_name, fetchFn, reachable, status) => {
    const { deps } = fake({ deps: { fetch: fetchFn as typeof fetch } });
    const report = await runPreflight(base, deps);
    expect(report.facilitator).toMatchObject({ ok: false, reachable, status });
    expect(report.ok).toBe(false);
  });

  it("fails when the RPC health check throws, still reports the rest, and hides the RPC URL", async () => {
    const { deps } = fake({ rpc: { getHealth: async () => Promise.reject(new Error(`connect failed: ${PUBNET_RPC}`)) } });
    const report = await runPreflight({ ...base, network: PUBNET }, deps);
    expect(report.chain.ok).toBe(false);
    expect(report.chain.error).toContain("connect failed");
    expect(report.asset.ok).toBe(true);
    expect(report.ok).toBe(false);
    expect(JSON.stringify(report)).not.toContain("provider-key");
  });

  it("fails the asset section when a read is refused", async () => {
    const { deps } = fake({ rpc: { simulateTransaction: async () => ({ error: "HostError: missing contract" }) } });
    const report = await runPreflight(base, deps);
    expect(report.asset).toMatchObject({ ok: false });
    expect(report.asset.error).toContain("missing contract");
    expect(report.ok).toBe(false);
  });
});

describe("renderPreflight", () => {
  it("prints every section and the mode", async () => {
    const enforcing = renderPreflight(await runPreflight({ ...flow, agent: AGENT }, fake().deps));
    for (const h of ["# Mooring preflight — stellar:testnet", "## Chain", "## Asset", "## Facilitator", "## Flow (enforcing)"]) {
      expect(enforcing).toContain(h);
    }
    expect(enforcing).toContain("33926 stroops (0.0033926 XLM)");
    expect(enforcing).toContain("Result: ok");
    expect(renderPreflight(await runPreflight(flow, fake().deps))).toContain("## Flow (unsigned)");
    expect(renderPreflight(await runPreflight({ ...base, network: PUBNET }, fake().deps))).toContain("## Flow (skipped)");
  });

  it("prints a refusal with its next step", async () => {
    const text = renderPreflight(await runPreflight({ ...flow, agent: AGENT }, fake({ enforcing: { error: refusal(8) } }).deps));
    expect(text).toContain("The card's budget for this period is used up");
    expect(text).toContain("over_budget");
    expect(text).toContain("Cause: This would put the card over its budget for the current period.");
    expect(text).toContain("Next: Wait until the period resets");
    expect(text).not.toContain("Allow it:");
  });

  it("prints the allow link of a refusal that has one", async () => {
    const report = await runPreflight({ ...flow, agent: AGENT }, fake({ enforcing: refusalInEvents(6) }).deps);
    report.flow!.refusal!.fixUrl = "https://app.example/allow?card=C";
    expect(renderPreflight(report)).toContain("- Allow it: https://app.example/allow?card=C");
  });
});

describe("realPreflightDeps", () => {
  it("exposes the four read methods of the RPC and no way to submit", () => {
    const { rpc } = realPreflightDeps(TESTNET);
    expect(Object.keys(rpc).sort()).toEqual(["getFeeStats", "getHealth", "getLatestLedger", "simulateTransaction"]);
    expect("sendTransaction" in rpc).toBe(false);
  });
});

describe("mooring preflight", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  async function run(args: string[], deps: PreflightDeps, env: Record<string, string> = {}) {
    const out: string[] = [];
    process.exitCode = undefined;
    const preflightDeps = vi.fn(() => deps);
    await buildProgram({ stdout: (s: string) => out.push(s), env, preflightDeps } as never).parseAsync(["node", "mooring", "preflight", ...args]);
    return { out: out.join("\n"), code: process.exitCode, preflightDeps };
  }
  const FLOW_ARGS = ["--card", CARD, "--merchant", MERCHANT, "--amount", "0.001"];

  it("prints Markdown and leaves the exit code at 0 when every section passed", async () => {
    const { deps, spies } = fake();
    const { out, code } = await run([], deps);
    expect(out).toContain("# Mooring preflight — stellar:testnet");
    expect(code).toBeUndefined();
    expect(spies.fetch.mock.calls[0]![0]).toBe("https://channels.openzeppelin.com/x402/testnet/supported");
  });

  it("exits 1 when a section failed; --json prints the report", async () => {
    const { deps } = fake({ rpc: { getHealth: async () => Promise.reject(new Error("down")) } });
    const { out, code } = await run(["--json"], deps);
    expect(JSON.parse(out)).toMatchObject({ network: "stellar:testnet", chain: { ok: false, error: "down" }, ok: false });
    expect(code).toBe(1);
  });

  it("is enforcing when the agent secret variable is set, and never prints the secret", async () => {
    const byDefault = await run([...FLOW_ARGS, "--json"], fake().deps, { AGENT_SECRET: AGENT.secret() });
    expect(JSON.parse(byDefault.out).flow.mode).toBe("enforcing");
    expect(byDefault.out).not.toContain(AGENT.secret());
    const named = await run([...FLOW_ARGS, "--json", "--agent-secret-env", "OTHER"], fake().deps, { OTHER: AGENT.secret() });
    expect(JSON.parse(named.out).flow.mode).toBe("enforcing");
    const none = await run([...FLOW_ARGS, "--json"], fake().deps);
    expect(JSON.parse(none.out).flow.mode).toBe("unsigned");
  });

  it("exits 1 on a malformed agent secret without printing it", async () => {
    const { out, code } = await run(FLOW_ARGS, fake().deps, { AGENT_SECRET: "not-a-valid-secret" });
    expect(out).toBe("Invalid agent secret in $AGENT_SECRET");
    expect(code).toBe(1);
  });

  it("--facilitator overrides the network's facilitator, without OZ_API_KEY", async () => {
    const { deps, spies } = fake();
    const { out } = await run(["--facilitator", FACILITATOR], deps, { OZ_API_KEY: "test-key" });
    const [url, init] = spies.fetch.mock.calls[0]!;
    expect(url).toBe(`${FACILITATOR}/supported`);
    expect(new Headers(init!.headers).get("authorization")).toBeNull();
    expect(out).toContain("custom facilitator: API key not sent");
  });

  it("sends OZ_API_KEY to the network's own facilitator", async () => {
    const { deps, spies } = fake();
    const { out } = await run([], deps, { OZ_API_KEY: "test-key" });
    expect(new Headers(spies.fetch.mock.calls[0]![1]!.headers).get("authorization")).toBe("Bearer test-key");
    expect(out).not.toContain("test-key");
  });
});
