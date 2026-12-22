import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REQUIRED_ENV = {
  NEXT_PUBLIC_STELLAR_NETWORK: "stellar:testnet",
  NEXT_PUBLIC_RPC_URL: "https://soroban-testnet.stellar.org",
  NEXT_PUBLIC_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  NEXT_PUBLIC_FACTORY_ADDRESS: "CBMSK4OSNLBEXTJWNEWX422RPVDEUNFEWADTSPECGBI26ESDYW65AUSE",
  NEXT_PUBLIC_USDC_SAC: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  NEXT_PUBLIC_CARD_WASM_HASH: "158b6acf3cde928e2c9c18c9e0f79fd29f7b847b7c73908c3972ef923c85d20f",
};

describe("config", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    for (const [key, value] of Object.entries(REQUIRED_ENV)) {
      process.env[key] = value;
    }
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("reads all required NEXT_PUBLIC_* values", async () => {
    const { config } = await import("../../lib/config");
    expect(config.factory).toBe(REQUIRED_ENV.NEXT_PUBLIC_FACTORY_ADDRESS);
    expect(config.usdc).toBe(REQUIRED_ENV.NEXT_PUBLIC_USDC_SAC);
    expect(config.network).toBe("stellar:testnet");
    expect(config.rpcUrl).toBe(REQUIRED_ENV.NEXT_PUBLIC_RPC_URL);
    expect(config.networkPassphrase).toBe(REQUIRED_ENV.NEXT_PUBLIC_NETWORK_PASSPHRASE);
    expect(config.cardWasmHash).toBe(REQUIRED_ENV.NEXT_PUBLIC_CARD_WASM_HASH);
  });

  it("normalizes the card WASM hash to lowercase and rejects a malformed one", async () => {
    process.env.NEXT_PUBLIC_CARD_WASM_HASH = REQUIRED_ENV.NEXT_PUBLIC_CARD_WASM_HASH.toUpperCase();
    const { config } = await import("../../lib/config");
    expect(config.cardWasmHash).toBe(REQUIRED_ENV.NEXT_PUBLIC_CARD_WASM_HASH);

    vi.resetModules();
    process.env.NEXT_PUBLIC_CARD_WASM_HASH = "abc";
    await expect(async () => {
      await import("../../lib/config");
    }).rejects.toThrow(/64 hex characters/);

    vi.resetModules();
    delete process.env.NEXT_PUBLIC_CARD_WASM_HASH;
    await expect(async () => {
      await import("../../lib/config");
    }).rejects.toThrow(/Missing NEXT_PUBLIC_CARD_WASM_HASH/);
  });

  it("throws when a required env var is missing", async () => {
    delete process.env.NEXT_PUBLIC_FACTORY_ADDRESS;
    await expect(async () => {
      await import("../../lib/config");
    }).rejects.toThrow(/Missing NEXT_PUBLIC_FACTORY_ADDRESS/);
  });

  describe("network gate", () => {
    const PUBNET_ENV = {
      NEXT_PUBLIC_STELLAR_NETWORK: "stellar:pubnet",
      NEXT_PUBLIC_RPC_URL: "https://rpc.example.com",
      NEXT_PUBLIC_NETWORK_PASSPHRASE: "Public Global Stellar Network ; September 2015",
      NEXT_PUBLIC_FACTORY_ADDRESS: "",
      NEXT_PUBLIC_USDC_SAC: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
      NEXT_PUBLIC_CARD_WASM_HASH: "ab".repeat(32),
    };
    const TESTNET_SET = {
      network: REQUIRED_ENV.NEXT_PUBLIC_STELLAR_NETWORK,
      rpcUrl: REQUIRED_ENV.NEXT_PUBLIC_RPC_URL,
      networkPassphrase: REQUIRED_ENV.NEXT_PUBLIC_NETWORK_PASSPHRASE,
      factory: REQUIRED_ENV.NEXT_PUBLIC_FACTORY_ADDRESS,
      usdc: REQUIRED_ENV.NEXT_PUBLIC_USDC_SAC,
      cardWasmHash: REQUIRED_ENV.NEXT_PUBLIC_CARD_WASM_HASH,
    };

    it("has no warning on testnet, flag or not", async () => {
      process.env.NEXT_PUBLIC_ALLOW_PUBNET = "1";
      const { config } = await import("../../lib/config");
      expect(config).toMatchObject(TESTNET_SET);
      expect(config.networkWarning).toBeUndefined();
    });

    it.each([undefined, "", "0", "true"])("falls back to the whole testnet set for pubnet with the flag at %j", async (flag) => {
      Object.assign(process.env, PUBNET_ENV);
      if (flag === undefined) delete process.env.NEXT_PUBLIC_ALLOW_PUBNET;
      else process.env.NEXT_PUBLIC_ALLOW_PUBNET = flag;
      const { config } = await import("../../lib/config");
      expect(config).toMatchObject(TESTNET_SET);
      expect(config.networkWarning).toContain("NEXT_PUBLIC_ALLOW_PUBNET=1");
      expect(config.networkWarning).not.toContain("\n");
    });

    it("falls back to the whole testnet set for an unknown network, even with the flag", async () => {
      Object.assign(process.env, PUBNET_ENV, { NEXT_PUBLIC_STELLAR_NETWORK: "mainnet", NEXT_PUBLIC_ALLOW_PUBNET: "1" });
      const { config } = await import("../../lib/config");
      expect(config).toMatchObject(TESTNET_SET);
      expect(config.networkWarning).toContain("NEXT_PUBLIC_STELLAR_NETWORK");
    });

    it("takes the pubnet values with the flag, and allows an empty factory", async () => {
      Object.assign(process.env, PUBNET_ENV, { NEXT_PUBLIC_ALLOW_PUBNET: "1" });
      const { config } = await import("../../lib/config");
      expect(config).toMatchObject({
        network: "stellar:pubnet",
        rpcUrl: PUBNET_ENV.NEXT_PUBLIC_RPC_URL,
        networkPassphrase: PUBNET_ENV.NEXT_PUBLIC_NETWORK_PASSPHRASE,
        factory: "",
        usdc: PUBNET_ENV.NEXT_PUBLIC_USDC_SAC,
        cardWasmHash: PUBNET_ENV.NEXT_PUBLIC_CARD_WASM_HASH,
      });
      expect(config.networkWarning).toBeUndefined();
    });

    it("still requires an RPC URL on pubnet", async () => {
      Object.assign(process.env, PUBNET_ENV, { NEXT_PUBLIC_ALLOW_PUBNET: "1", NEXT_PUBLIC_RPC_URL: "" });
      await expect(import("../../lib/config")).rejects.toThrow(/Missing NEXT_PUBLIC_RPC_URL/);
    });

    it("falls back to the same testnet deployment .env.example names", async () => {
      const { readFileSync } = await import("node:fs");
      const { resolve } = await import("node:path");
      const example = readFileSync(resolve(process.cwd(), ".env.example"), "utf8");
      Object.assign(process.env, PUBNET_ENV);
      delete process.env.NEXT_PUBLIC_ALLOW_PUBNET;
      const { config } = await import("../../lib/config");
      expect(example).toContain(`NEXT_PUBLIC_FACTORY_ADDRESS=${config.factory}\n`);
      expect(example).toContain(`NEXT_PUBLIC_USDC_SAC=${config.usdc}\n`);
      expect(example).toContain(`NEXT_PUBLIC_CARD_WASM_HASH=${config.cardWasmHash}\n`);
      expect(example).toContain(`NEXT_PUBLIC_RPC_URL=${config.rpcUrl}\n`);
      expect(example).toContain(`NEXT_PUBLIC_NETWORK_PASSPHRASE="${config.networkPassphrase}"\n`);
    });
  });

  /**
   * A regression guard for the production bug in Task 10: `lib/config.ts`
   * read `process.env[name]` dynamically, which Next cannot inline — the
   * browser bundle then threw "Missing NEXT_PUBLIC_…" on load while
   * `next dev` worked. Under vitest both forms behave identically, so no
   * behavioural test can catch it; the source text can.
   */
  it("reads every NEXT_PUBLIC_* value as a literal expression Next can inline", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const source = readFileSync(resolve(process.cwd(), "lib/config.ts"), "utf8")
      // Comments explain the rule (and quote the wrong form); only code counts.
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");

    // No computed/dynamic reads: `process.env[…]`, destructuring, or aliasing.
    expect(source).not.toMatch(/process\.env\s*\[/);
    expect(source).not.toMatch(/const\s*\{[^}]*\}\s*=\s*process\.env/);

    for (const name of [...Object.keys(REQUIRED_ENV), "NEXT_PUBLIC_ALLOW_PUBNET"]) {
      expect(source).toContain(`process.env.${name}`);
    }
    expect(source).toContain("process.env.NODE_ENV");
  });
});
