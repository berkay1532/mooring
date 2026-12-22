import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { createMooringClient } from "../src/client.js";
import { deploymentFor } from "../src/deployments.js";
import { explainDenial } from "../src/explain.js";
import { cardChargeMethod } from "../src/mpp/charge.js";
import { CardExactStellarScheme } from "../src/scheme.js";
import * as index from "../src/index.js";
import {
  EXPLORER_BY_NETWORK,
  FACILITATOR_BY_NETWORK,
  PubnetLocked,
  USDC_BY_NETWORK,
  resolveNetwork,
} from "../src/network.js";

const TESTNET_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PUBNET_USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const RPC = "https://rpc.pubnet.test";
const LOCKED =
  "pubnet_locked: stellar:pubnet is behind a flag until the audit: set MOORING_ALLOW_PUBNET=1. " +
  "There is no Mooring factory on pubnet; cards cannot be created there yet.";
const NEEDS_RPC =
  "rpc_required: stellar:pubnet needs an RPC URL (--rpc or MOORING_RPC_URL); " +
  "pick a provider from developers.stellar.org/docs/data/apis/rpc/providers";

function thrown(fn: () => unknown): PubnetLocked {
  try {
    fn();
  } catch (err) {
    return err as PubnetLocked;
  }
  throw new Error("did not throw");
}

afterEach(() => vi.unstubAllEnvs());

describe("network tables", () => {
  it("holds the USDC, facilitator and explorer of both networks", () => {
    expect(USDC_BY_NETWORK).toEqual({ "stellar:testnet": TESTNET_USDC, "stellar:pubnet": PUBNET_USDC });
    expect(FACILITATOR_BY_NETWORK).toEqual({
      "stellar:testnet": "https://channels.openzeppelin.com/x402/testnet",
      "stellar:pubnet": "https://channels.openzeppelin.com/x402",
    });
    expect(EXPLORER_BY_NETWORK).toEqual({
      "stellar:testnet": "https://stellar.expert/explorer/testnet",
      "stellar:pubnet": "https://stellar.expert/explorer/public",
    });
    expect(USDC_BY_NETWORK["stellar:testnet"]).toBe(deploymentFor("stellar:testnet").usdc);
  });

  it("is exported from the package entry, and pubnet still has no deployment", () => {
    expect(index.resolveNetwork).toBe(resolveNetwork);
    expect(index.PubnetLocked).toBe(PubnetLocked);
    expect(index.USDC_BY_NETWORK).toBe(USDC_BY_NETWORK);
    expect(index.FACILITATOR_BY_NETWORK).toBe(FACILITATOR_BY_NETWORK);
    expect(index.EXPLORER_BY_NETWORK).toBe(EXPLORER_BY_NETWORK);
    expect(() => deploymentFor("stellar:pubnet")).toThrow(/not deployed on stellar:pubnet/);
  });
});

describe("resolveNetwork", () => {
  it("defaults to testnet with the public RPC", () => {
    expect(resolveNetwork({}, {})).toEqual({
      network: "stellar:testnet",
      passphrase: "Test SDF Network ; September 2015",
      rpcUrl: "https://soroban-testnet.stellar.org",
      usdc: TESTNET_USDC,
      facilitatorUrl: "https://channels.openzeppelin.com/x402/testnet",
      explorerBase: "https://stellar.expert/explorer/testnet",
    });
  });

  it("resolves pubnet with the flag (option or env) and an RPC (option or env)", () => {
    const expected = {
      network: "stellar:pubnet",
      passphrase: "Public Global Stellar Network ; September 2015",
      rpcUrl: RPC,
      usdc: PUBNET_USDC,
      facilitatorUrl: "https://channels.openzeppelin.com/x402",
      explorerBase: "https://stellar.expert/explorer/public",
    };
    expect(resolveNetwork({ network: "stellar:pubnet", allowPubnet: true, rpcUrl: RPC }, {})).toEqual(expected);
    expect(
      resolveNetwork({ network: "stellar:pubnet" }, { MOORING_ALLOW_PUBNET: "1", MOORING_RPC_URL: RPC }),
    ).toEqual(expected);
  });

  it("prefers the given RPC and USDC over env and defaults", () => {
    const net = resolveNetwork(
      { rpcUrl: "https://mine.test", usdc: PUBNET_USDC },
      { MOORING_RPC_URL: "https://env.test" },
    );
    expect(net).toMatchObject({ rpcUrl: "https://mine.test", usdc: PUBNET_USDC });
    expect(resolveNetwork({}, { MOORING_RPC_URL: "https://env.test" }).rpcUrl).toBe("https://env.test");
    expect(resolveNetwork({ rpcUrl: "" }, { MOORING_RPC_URL: " " }).rpcUrl).toBe(
      "https://soroban-testnet.stellar.org",
    );
  });

  it("reads process.env when no env is passed", () => {
    vi.stubEnv("MOORING_ALLOW_PUBNET", "1");
    vi.stubEnv("MOORING_RPC_URL", RPC);
    expect(resolveNetwork({ network: "stellar:pubnet" }).rpcUrl).toBe(RPC);
  });

  it.each([undefined, "0", "true", ""])("locks pubnet when MOORING_ALLOW_PUBNET is %j", (flag) => {
    const err = thrown(() =>
      resolveNetwork({ network: "stellar:pubnet", rpcUrl: RPC }, { MOORING_ALLOW_PUBNET: flag }),
    );
    expect(err).toBeInstanceOf(PubnetLocked);
    expect(err.name).toBe("PubnetLocked");
    expect(err.code).toBe("pubnet_locked");
    expect(err.message).toBe(LOCKED);
  });

  it("requires an RPC URL on pubnet", () => {
    const err = thrown(() => resolveNetwork({ network: "stellar:pubnet", allowPubnet: true }, {}));
    expect(err.code).toBe("rpc_required");
    expect(err.message).toBe(NEEDS_RPC);
  });

  it.each(["stellar:futurenet", "testnet", "", "toString"])("rejects the network %j", (network) => {
    const err = thrown(() => resolveNetwork({ network }, {}));
    expect(err).toBeInstanceOf(PubnetLocked);
    expect(err.code).toBe("invalid_network");
    expect(err.message.startsWith("invalid_network: ")).toBe(true);
  });

  it.each(["pubnet_locked", "rpc_required", "invalid_network"] as const)(
    "explainDenial reads %s from the error and from its printed forms",
    (code) => {
      const err = new PubnetLocked(code);
      expect(err.message.startsWith(`${code}: `)).toBe(true);
      for (const input of [err, new Error(err.message), new Error(String(err)), new Error(`Error: ${err.message}`)]) {
        expect(explainDenial(input)).toMatchObject({ code, stage: "config" });
      }
    },
  );
});

describe("the client's entry points are gated", () => {
  const base = {
    card: "CAJPWJBFBM6WMYZBRURA7VW3GKSLMHTHIIZIRFVFKUSAPWX4526YAHCJ",
    agent: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)),
    network: "stellar:pubnet" as const,
    rpcUrl: RPC,
  };
  const entries = {
    createMooringClient: (o: typeof base & { allowPubnet?: boolean }) => createMooringClient(o),
    CardExactStellarScheme: (o: typeof base & { allowPubnet?: boolean }) => new CardExactStellarScheme(o),
    cardChargeMethod: (o: typeof base & { allowPubnet?: boolean }) =>
      cardChargeMethod({ ...o, usdc: PUBNET_USDC }),
  };

  it.each(Object.entries(entries))("%s is locked without the flag and builds with it", (_name, build) => {
    vi.stubEnv("MOORING_ALLOW_PUBNET", "");
    expect(() => build(base)).toThrow(LOCKED);
    expect(() => build({ ...base, allowPubnet: true })).not.toThrow();
  });
});
