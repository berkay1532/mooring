#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { Server } from "@stellar/stellar-sdk/rpc";
import { Command, Option } from "commander";
import {
  CardPolicyDenied,
  DEFAULT_APP_URL,
  GuardDenied,
  PaymentError,
  PubnetLocked,
  createCard,
  deploymentFor,
  explainDenial,
  nextCardIndex,
  parseGuardConfig,
  pay,
  readCardInfo,
  readMerchants,
  resolveNetwork,
  type CardInfo,
  type Guard,
  type GuardCaps,
  type GuardConfig,
  type NetworkConfig,
  type StellarNetwork,
} from "@mooring-live/x402-client";
import {
  appendReceipt,
  defaultStateDir,
  exportReceipts,
  fileGuard,
  loadGuardConfig,
  readReceipts,
} from "@mooring-live/x402-client/node";
import { buildPolicy } from "./create-args.js";
import { registerGuardCommands } from "./guard-commands.js";
import { realPreflightDeps, renderPreflight, runPreflight, type PreflightDeps } from "./preflight.js";

/** Everything `buildProgram` needs from the outside world; tests inject fakes. */
export interface CliDeps {
  readCardInfo: typeof readCardInfo;
  readMerchants: typeof readMerchants;
  createCard: typeof createCard;
  nextCardIndex: typeof nextCardIndex;
  pay: typeof pay;
  /** The guard over `stateDir` with these caps (base units). */
  guardFor: (stateDir: string, caps: GuardCaps) => Guard;
  appendReceipt: typeof appendReceipt;
  exportReceipts: typeof exportReceipts;
  readReceipts: typeof readReceipts;
  loadGuardConfig: typeof loadGuardConfig;
  /** What `preflight` reads and simulates through on this network. */
  preflightDeps: (net: NetworkConfig) => PreflightDeps;
  /** Where the guard state, stop file and receipt ledger live. */
  stateDir: () => string;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  stdout: (line: string) => void;
}

const realDeps: CliDeps = {
  readCardInfo,
  readMerchants,
  createCard,
  nextCardIndex,
  pay,
  guardFor: (stateDir, caps) => fileGuard({ stateDir, caps }),
  appendReceipt,
  exportReceipts,
  readReceipts,
  loadGuardConfig,
  preflightDeps: realPreflightDeps,
  stateDir: () => defaultStateDir(process.env),
  env: process.env,
  cwd: () => process.cwd(),
  stdout: (line: string) => process.stdout.write(`${line}\n`),
};

/** JSON.stringify that renders bigints as strings and byte arrays as hex, instead of throwing or dumping index-keyed objects. */
function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v), 2);
}

/** Deep-converts every bigint to a string and every byte array to hex, for table/plain printing. */
function stringifyBigints(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return value.map(stringifyBigints);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stringifyBigints(v)]));
  }
  return value;
}

/** A refusal as the CLI prints it: what happened, why, and what to do next. */
function printExplanation(deps: CliDeps, err: Error): void {
  const e = explainDenial(err);
  // The bracket is the machine-readable form, for scripts.
  const tag = err instanceof CardPolicyDenied ? ` [${err.reason} at ${err.stage}]` : "";
  deps.stdout(`Refused: ${e.title}${tag}`);
  deps.stdout(e.cause);
  deps.stdout(`Next: ${e.fix}`);
  if (e.fixUrl) deps.stdout(`Allow it: ${e.fixUrl}`);
}

/** The network options shared by every command that reads or pays on chain. */
type NetworkOpts = { network: StellarNetwork; rpc?: string; allowPubnet?: boolean };

function withNetworkOptions(command: Command): Command {
  return command
    .addOption(
      new Option("--network <network>", "stellar network").choices(["stellar:testnet", "stellar:pubnet"]).default("stellar:testnet"),
    )
    .option("--rpc <url>", "RPC URL (default: MOORING_RPC_URL, then the public testnet RPC; required on pubnet)")
    .option("--allow-pubnet", "unlock stellar:pubnet (or MOORING_ALLOW_PUBNET=1)");
}

/** The network the options select, or `null` after printing why it is refused (exit 1). */
function networkFor(deps: CliDeps, opts: NetworkOpts): NetworkConfig | null {
  try {
    return resolveNetwork({ network: opts.network, rpcUrl: opts.rpc, allowPubnet: opts.allowPubnet }, deps.env);
  } catch (err) {
    if (!(err instanceof PubnetLocked)) throw err;
    deps.stdout(err.message);
    process.exitCode = 1;
    return null;
  }
}

export function buildProgram(deps: CliDeps = realDeps): Command {
  const program = new Command();
  program
    .name("mooring")
    .description("CLI for Mooring spending cards (Soroban custom accounts on Stellar)")
    .version("0.5.0");

  program
    .command("keygen")
    .description("Generate a new agent keypair for a Mooring card signer")
    .option("--hex", "also print the 32-byte public key as hex, for `create_card --signer`")
    .action((opts: { hex?: boolean }) => {
      const kp = Keypair.random();
      deps.stdout(`Public key: ${kp.publicKey()}`);
      deps.stdout(`Secret key: ${kp.secret()}`);
      deps.stdout("WARNING: the secret key is shown once and never stored. Save it now (e.g. as AGENT_SECRET) — Mooring does not keep a copy.");
      if (opts.hex) {
        const hex = Buffer.from(kp.rawPublicKey()).toString("hex");
        deps.stdout(`Signer hex: ${hex}`);
      }
    });

  withNetworkOptions(program.command("status"))
    .description("Print a card's on-chain info and merchant allowlist")
    .requiredOption("--card <address>", "card contract address (C...)")
    .option("--json", "print machine-readable JSON instead of a table")
    .action(async (opts: NetworkOpts & { card: string; json?: boolean }) => {
      const net = networkFor(deps, opts);
      if (!net) return;
      const { rpcUrl, passphrase } = net;
      const [info, merchants] = await Promise.all([
        deps.readCardInfo(rpcUrl, passphrase, opts.card),
        deps.readMerchants(rpcUrl, passphrase, opts.card),
      ]);
      if (opts.json) {
        deps.stdout(toJson({ info, merchants }));
        return;
      }
      deps.stdout(`Label: ${info.label}`);
      deps.stdout(`Card: ${opts.card}`);
      deps.stdout(`Network: ${opts.network}`);
      deps.stdout("Info:");
      deps.stdout(toJson(stringifyBigints(info)));
      deps.stdout("Merchants:");
      deps.stdout(merchants.length ? merchants.map((m) => `  ${m}`).join("\n") : "  (none)");
    });

  withNetworkOptions(program.command("pay"))
    .description("Pay an x402- or MPP-protected URL from a Mooring card, within the local guard's caps")
    .argument("<url>", "the paid URL to request")
    .requiredOption("--card <address>", "card contract address (C...)")
    .option("--agent-secret-env <name>", "env var holding the agent's Stellar secret key", "AGENT_SECRET")
    .option("--no-precheck", "skip the local policy pre-check before signing")
    .option("--daily-cap <usdc>", "local cap on today's spend from this card, in USDC (overrides mooring.guard.json / MOORING_DAILY_CAP)")
    .option("--total-cap <usdc>", "local cap on the card's total spend, in USDC (overrides mooring.guard.json / MOORING_TOTAL_CAP)")
    .option("--max-per-tx <usdc>", "local cap on one payment, in USDC (overrides mooring.guard.json / MOORING_MAX_PER_TX)")
    .option("--no-guard", "pay without the local guard (no caps, no stop switch); receipts are still recorded")
    .option("--no-report", "do not send a denied payment's signed receipt to the Mooring app (or MOORING_REPORT_DENIALS=0)")
    .option("--json", "print { protocol, settlement, receipt } as JSON instead of the response")
    .action(
      async (
        url: string,
        opts: NetworkOpts & {
          card: string;
          agentSecretEnv: string;
          precheck: boolean;
          dailyCap?: string;
          totalCap?: string;
          maxPerTx?: string;
          guard: boolean;
          report: boolean;
          json?: boolean;
        },
      ) => {
        const net = networkFor(deps, opts);
        if (!net) return;
        const secretEnvName = opts.agentSecretEnv ?? "AGENT_SECRET";
        const secret = deps.env[secretEnvName];
        if (!secret) {
          deps.stdout(`Missing agent secret: set ${secretEnvName} to the agent's Stellar secret key (S...).`);
          process.exitCode = 2;
          return;
        }
        let agent: Keypair;
        try {
          agent = Keypair.fromSecret(secret);
        } catch {
          deps.stdout(`Invalid agent secret in $${secretEnvName}`);
          process.exitCode = 1;
          return;
        }

        const stateDir = deps.stateDir();
        let guard: Guard | undefined;
        if (opts.guard) {
          let caps: GuardCaps;
          try {
            const flags: GuardConfig = {};
            if (opts.dailyCap !== undefined) flags.dailyCap = opts.dailyCap;
            if (opts.totalCap !== undefined) flags.totalCap = opts.totalCap;
            if (opts.maxPerTx !== undefined) flags.maxPerTx = opts.maxPerTx;
            caps = parseGuardConfig({ ...deps.loadGuardConfig(deps.cwd(), deps.env), ...flags });
          } catch (err) {
            deps.stdout(err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
            return;
          }
          guard = deps.guardFor(stateDir, caps);
        }

        try {
          const result = await deps.pay(url, undefined, {
            card: opts.card,
            agent,
            network: net.network,
            rpcUrl: net.rpcUrl,
            allowPubnet: opts.allowPubnet,
            precheck: opts.precheck,
            guard,
            report: opts.report && deps.env.MOORING_REPORT_DENIALS?.trim() !== "0" ? {} : false,
            onReceipt: (r) => deps.appendReceipt(stateDir, r),
          });
          if (opts.json) {
            deps.stdout(toJson({ protocol: result.protocol, settlement: result.settlement, receipt: result.receipt }));
            return;
          }
          deps.stdout(`HTTP ${result.response.status}`);
          deps.stdout(`Protocol: ${result.protocol}`);
          if (result.settlement) {
            deps.stdout(`Settlement: ${result.settlement.txHash} (${result.settlement.network})`);
          }
          if (result.receipt) deps.stdout(`Receipt: ${result.receipt.id}`);
          deps.stdout(await result.response.text());
        } catch (err) {
          if (err instanceof GuardDenied) {
            deps.stdout(
              `refused before signing: ${err.reason} (${err.attempted} USDC attempted${err.limit !== undefined ? `, limit ${err.limit}` : ""})`,
            );
            printExplanation(deps, err);
            process.exitCode = 2;
            return;
          }
          if (err instanceof CardPolicyDenied) {
            printExplanation(deps, err);
            process.exitCode = 2;
            return;
          }
          if (err instanceof PaymentError && err.detail?.startsWith("agent_unfunded")) {
            // An agent-paid MPP charge needs the agent account to exist with XLM for the fee.
            printExplanation(deps, err);
            process.exitCode = 1;
            return;
          }
          throw err;
        }
      },
    );

  withNetworkOptions(program.command("create"))
    .description("Create a card through the factory, signed by the owner (OWNER_SECRET), at the next discoverable salt")
    .requiredOption("--label <text>", "card name shown in the app (1-32 bytes)")
    .requiredOption("--signer <key>", "the agent's public key (G... or 64 hex from `mooring keygen --hex`)")
    .requiredOption("--budget <usdc>", "spending budget per period, in USDC (e.g. 5 or 0.25)")
    .requiredOption("--period <duration>", "budget period: 1d, 12h, 30m or seconds")
    .option("--max-per-tx <usdc>", "cap for a single payment (default: the budget)")
    .option("--expiry <when>", "+30d, +12h or an ISO date (default +30d)")
    .option("--owner-secret-env <name>", "env var holding the owner's Stellar secret key", "OWNER_SECRET")
    .option("--salt <index>", "deployer salt index (default: the next unused one, so the app discovers the card)")
    .option("--factory <address>", "factory contract (default: the known deployment for --network)")
    .option("--token <address>", "token the card holds (default: the network's USDC SAC)")
    .option("--json", "print machine-readable JSON")
    .action(
      async (opts: NetworkOpts & {
        label: string;
        signer: string;
        budget: string;
        period: string;
        maxPerTx?: string;
        expiry?: string;
        ownerSecretEnv: string;
        salt?: string;
        factory?: string;
        token?: string;
        json?: boolean;
      }) => {
        const net = networkFor(deps, opts);
        if (!net) return;
        const secretEnvName = opts.ownerSecretEnv ?? "OWNER_SECRET";
        const secret = process.env[secretEnvName];
        if (!secret) {
          deps.stdout(`Missing owner secret: set ${secretEnvName} to the card owner's Stellar secret key (S...).`);
          process.exitCode = 2;
          return;
        }
        let owner: Keypair;
        try {
          owner = Keypair.fromSecret(secret);
        } catch {
          deps.stdout(`Invalid owner secret in $${secretEnvName}`);
          process.exitCode = 1;
          return;
        }
        let built: ReturnType<typeof buildPolicy>;
        try {
          built = buildPolicy(opts);
        } catch (err) {
          deps.stdout(err instanceof Error ? err.message : String(err));
          process.exitCode = 1;
          return;
        }
        let factory = opts.factory;
        let token = opts.token;
        if (!factory || !token) {
          try {
            const d = deploymentFor(opts.network);
            factory ??= d.factory;
            token ??= d.usdc;
          } catch (err) {
            deps.stdout(err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
            return;
          }
        }
        const networkPassphrase = net.passphrase;
        const server = new Server(net.rpcUrl);
        let saltIndex: number;
        if (opts.salt !== undefined) {
          saltIndex = Number(opts.salt);
          if (!Number.isInteger(saltIndex) || saltIndex < 0) {
            deps.stdout("salt: must be a non-negative integer");
            process.exitCode = 1;
            return;
          }
        } else {
          saltIndex = await deps.nextCardIndex(owner.publicKey(), { rpc: server, factory, passphrase: networkPassphrase });
        }
        const result = await deps.createCard(
          { owner, signer: built.signer, token, label: built.label, policy: built.policy, saltIndex, factory, networkPassphrase },
          { rpc: server },
        );
        if (opts.json) {
          deps.stdout(toJson({ ...result, network: opts.network, factory, token, policy: built.policy, label: built.label }));
          return;
        }
        deps.stdout(`Card: ${result.card}`);
        deps.stdout(`Label: ${built.label}`);
        deps.stdout(`Owner: ${result.owner}`);
        deps.stdout(`Salt index: ${result.saltIndex}`);
        deps.stdout(`Network: ${opts.network}`);
        deps.stdout(`Tx: ${result.txHash}`);
        deps.stdout(`Next: send USDC to the card address, then open ${DEFAULT_APP_URL}/cards with the owner's wallet — the card is discovered there without importing it.`);
      },
    );

  withNetworkOptions(program.command("preflight"))
    .description("Check a network, and optionally a card's payment on it, by reads and simulations only; nothing is submitted")
    .option("--card <address>", "card contract address (C...) to check a payment from")
    .option("--merchant <address>", "who the simulated payment goes to (G... or C...)")
    .option("--amount <usdc>", "the simulated payment, in USDC (e.g. 0.001)")
    .option("--facilitator <url>", "x402 facilitator to check (default: OZ Channels for the network; OZ_API_KEY is sent when set, and only to channels.openzeppelin.com)")
    .option(
      "--agent-secret-env <name>",
      "env var holding the agent's Stellar secret key; when it is set, the payment is signed and simulated with the card's policy enforced",
      "AGENT_SECRET",
    )
    .option("--json", "print the report as JSON")
    .action(
      async (
        opts: NetworkOpts & {
          card?: string;
          merchant?: string;
          amount?: string;
          facilitator?: string;
          agentSecretEnv: string;
          json?: boolean;
        },
      ) => {
        const net = networkFor(deps, opts);
        if (!net) return;
        const secret = opts.card === undefined ? undefined : deps.env[opts.agentSecretEnv];
        let agent: Keypair | undefined;
        if (secret) {
          try {
            agent = Keypair.fromSecret(secret);
          } catch {
            deps.stdout(`Invalid agent secret in $${opts.agentSecretEnv}`);
            process.exitCode = 1;
            return;
          }
        }
        const report = await runPreflight(
          {
            network: net,
            card: opts.card,
            merchant: opts.merchant,
            amount: opts.amount,
            agent,
            facilitatorUrl: opts.facilitator ?? net.facilitatorUrl,
            ozApiKey: deps.env.OZ_API_KEY?.trim() || undefined,
          },
          deps.preflightDeps(net),
        );
        deps.stdout(opts.json ? toJson(report) : renderPreflight(report));
        if (!report.ok) process.exitCode = 1;
      },
    );

  registerGuardCommands(program, deps);

  return program;
}

// Re-exported so callers building `--json` output against `status` can type the result.
export type { CardInfo };

/**
 * Resolves a path through symlinks, falling back to a plain `path.resolve`
 * when the path does not exist (e.g. under test) or cannot be read.
 */
function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// Robust equivalent of `import.meta.url === \`file://${process.argv[1]}\``:
// resolves both sides through symlinks before comparing, so it works when the
// CLI is invoked through its installed bin symlink (npm links `mooring` into
// `node_modules/.bin`, which points at the package under `node_modules/@mooring-live/cli`,
// itself a workspace symlink — `fileURLToPath(import.meta.url)` follows all of
// that back to the real `dist/index.js`, but `process.argv[1]` does not unless
// resolved the same way). Never runs `parseAsync` when the module is only imported.
const isMainModule =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realOrResolved(process.argv[1]);

if (isMainModule) {
  void buildProgram()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
