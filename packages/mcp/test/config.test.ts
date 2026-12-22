import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PubnetLocked, USDC_BY_NETWORK } from "@mooring-live/x402-client";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { configFromEnv } from "../src/config.js";

const CARD = StrKey.encodeContract(Buffer.alloc(32, 7));
const SECRET = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).secret();
const HOME = "/nowhere/home";
const base = { MOORING_CARD: CARD };

/** The error `configFromEnv` throws for `env`. */
function failure(env: Record<string, string | undefined>): string {
  try {
    configFromEnv(env, HOME);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected configFromEnv to throw");
}

describe("configFromEnv", () => {
  it("fills the defaults from the card alone", () => {
    expect(configFromEnv(base, HOME)).toEqual({
      card: CARD,
      agentSecret: undefined,
      network: {
        network: "stellar:testnet",
        passphrase: "Test SDF Network ; September 2015",
        rpcUrl: "https://soroban-testnet.stellar.org",
        usdc: USDC_BY_NETWORK["stellar:testnet"],
        facilitatorUrl: "https://channels.openzeppelin.com/x402/testnet",
        explorerBase: "https://stellar.expert/explorer/testnet",
      },
      appUrl: "https://app.mooring.live",
      stateDir: path.join(HOME, ".mooring"),
      // Base units: the default daily cap of 1 USDC.
      caps: { dailyCap: "10000000" },
      reportDenials: true,
      allowPubnet: false,
    });
  });

  it("reads the optional variables", () => {
    const cfg = configFromEnv(
      {
        ...base,
        MOORING_AGENT_SECRET: SECRET,
        MOORING_RPC_URL: "https://rpc.example.com",
        MOORING_APP_URL: "http://localhost:3000/",
        MOORING_HOME: "/state",
        MOORING_REPORT_DENIALS: "0",
      },
      HOME,
    );
    expect(cfg).toMatchObject({
      agentSecret: SECRET,
      network: { rpcUrl: "https://rpc.example.com" },
      appUrl: "http://localhost:3000",
      stateDir: "/state",
      reportDenials: false,
    });
  });

  it("takes the caps from the environment in USDC", () => {
    const cfg = configFromEnv(
      { ...base, MOORING_DAILY_CAP: "0.5", MOORING_TOTAL_CAP: "20", MOORING_MAX_PER_TX: "0.01" },
      HOME,
    );
    expect(cfg.caps).toEqual({ dailyCap: "5000000", totalCap: "200000000", maxPerTx: "100000" });
  });

  it("keeps a daily cap from mooring.guard.json over the default", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mooring-mcp-"));
    try {
      writeFileSync(path.join(dir, "mooring.guard.json"), JSON.stringify({ dailyCap: "3" }));
      expect(configFromEnv(base, HOME, dir).caps).toEqual({ dailyCap: "30000000" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the error for a broken mooring.guard.json on one line", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mooring-mcp-"));
    try {
      writeFileSync(path.join(dir, "mooring.guard.json"), '{\n  "dailyCap": oops\n}\n');
      let message = "";
      try {
        configFromEnv(base, HOME, dir);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain("mooring.guard.json");
      expect(message).not.toContain("\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires a valid card address", () => {
    expect(failure({})).toContain("MOORING_CARD");
    expect(failure({ MOORING_CARD: "CNOTACARD" })).toContain("MOORING_CARD");
  });

  it("rejects a malformed secret without echoing it", () => {
    const bad = `${SECRET.slice(0, -4)}oops`;
    const message = failure({ ...base, MOORING_AGENT_SECRET: bad });
    expect(message).toContain("MOORING_AGENT_SECRET");
    expect(message).not.toContain(bad);
    expect(message).not.toContain("\n");
  });

  it("rejects a malformed cap and app URL", () => {
    expect(failure({ ...base, MOORING_DAILY_CAP: "lots" })).toContain("dailyCap");
    expect(failure({ ...base, MOORING_APP_URL: "not a url" })).toContain("MOORING_APP_URL");
  });

  it("locks pubnet behind the flag and an RPC URL", () => {
    const pubnet = { ...base, MOORING_NETWORK: "stellar:pubnet" };
    expect(failure({ ...base, MOORING_NETWORK: "mainnet" })).toBe(new PubnetLocked("invalid_network").message);
    expect(failure(pubnet)).toBe(
      "pubnet_locked: stellar:pubnet is behind a flag until the audit: set MOORING_ALLOW_PUBNET=1. " +
        "There is no Mooring factory on pubnet; cards cannot be created there yet.",
    );
    expect(failure({ ...pubnet, MOORING_ALLOW_PUBNET: "1" })).toBe(new PubnetLocked("rpc_required").message);
    const cfg = configFromEnv({ ...pubnet, MOORING_ALLOW_PUBNET: "1", MOORING_RPC_URL: "https://rpc.example.com" }, HOME);
    expect(cfg).toMatchObject({
      network: {
        network: "stellar:pubnet",
        rpcUrl: "https://rpc.example.com",
        passphrase: "Public Global Stellar Network ; September 2015",
        usdc: USDC_BY_NETWORK["stellar:pubnet"],
      },
      allowPubnet: true,
    });
  });
});
