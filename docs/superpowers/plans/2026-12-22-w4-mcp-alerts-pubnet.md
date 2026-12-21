# Week 4 Implementation Plan — MCP server + skill, alerts + CSV, pubnet behind a flag

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the second-month SOW's week-4 scope: `@mooring-live/mcp` + the `mooring` skill (D1c), owner alerts + denial reports + CSV export (D2c), `stellar:pubnet` behind a flag with a simulation-only preflight and a mainnet runbook draft (D3c), plus docs and testnet evidence.

**Architecture:** Three PRs on top of `main` (2fcd0ba). PR D adds `explainDenial` to the client and a new stdio MCP package that wraps the client's `pay()`/card reads/file guard, plus a skill. PR E adds signed denial reports (client → app), an owner session built from a never-submittable challenge transaction, Neon tables for denials/alert settings/alert log, an evaluator that runs after the indexer applies new payments and in the denials endpoint, Resend e-mail and HMAC webhooks, a CSV route and an Alerts panel. PR F adds a network gate (`resolveNetwork`) used by client/CLI/kit/web, a `mooring preflight` command, the runbook, the W3 backlog batch and the evidence docs.

**Tech Stack:** TypeScript (NodeNext, tsc), vitest, Next 15 App Router + PGlite tests + Playwright, `@modelcontextprotocol/server` 2.6 + `zod` 4, `@stellar/stellar-sdk` 17.4.0, Neon Postgres, Resend REST, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-22-w4-mcp-alerts-pubnet-design.md` (read §0–§6; §6 holds rulings that override earlier wording).

**Context map (facts about the existing code, read before touching a package):** `/private/tmp/claude-501/-Users-beko-Documents-beko-Mooring/aa2c2bfb-91f0-47fc-af3b-458b5de7f45b/scratchpad/w4-context.md`.

## Global Constraints

- Repo language English only (code, comments, docs, commits). Mooring is a production product, not a demo — never write "demo".
- `@stellar/stellar-sdk` **17.4.0** pinned exactly; `@x402/*` **2.32.0**; `mppx` **0.22.1**; `@modelcontextprotocol/server` **^2.6.0**; `zod` **^4.2.0**. Node ≥ 20 for packages.
- Versions after this plan: `@mooring-live/x402-client` **0.5.0**, `@mooring-live/cli` **0.5.0** (also the hard-coded `.version("0.5.0")`), `create-mooring-agent` **0.2.0** (template dep `"@mooring-live/x402-client": "^0.5.0"`), `@mooring-live/mcp` **0.1.0**.
- Amounts in every user- or agent-facing output are decimal USDC strings (`"0.001"`); base units (7 decimals, `numeric(30,0)`) only in storage and on the wire with the chain.
- Secrets (`MOORING_AGENT_SECRET`, `AGENT_SECRET`, `OWNER_SECRET`, `OZ_API_KEY`, `MPP_SECRET_KEY`, `RESEND_API_KEY`, `MOORING_AUTH_SECRET`, `CRON_SECRET`, `DATABASE_URL`, webhook secrets, `.env*`) never appear in output, logs, receipts, alerts, tests, fixtures or commits. Tests use `Keypair.fromRawEd25519Seed(Buffer.alloc(32, n))` keys.
- MCP stdio: nothing but the protocol on stdout; diagnostics to stderr.
- `apps/web` must run with no `DATABASE_URL` and no `MOORING_AUTH_SECRET` (features answer 503 / hide; nothing throws at import). `NEXT_PUBLIC_*` reads are literal `process.env.NEXT_PUBLIC_X` expressions.
- Web API routes: `export const runtime = "nodejs"`, rate limiter from `lib/merchants/ratelimit.ts`, 503 `{ error: "no_database" }` pattern as in `lib/indexer/handlers.ts`.
- Denials, alert settings and alert logs are **owner-only** (session cookie `mooring_owner`); anonymous activity/CSV show on-chain data only.
- Library `pay()` default `report` is **off**; CLI, kit and MCP default **on** with `MOORING_REPORT_DENIALS=0` / `--no-report` opt-out.
- `stellar:pubnet` needs **both** `MOORING_ALLOW_PUBNET=1` (or the CLI flag `--allow-pubnet` / web `NEXT_PUBLIC_ALLOW_PUBNET=1`) **and** an explicit RPC URL. Error codes `pubnet_locked`, `rpc_required`, `invalid_network`. Pubnet USDC SAC `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`; testnet `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`; facilitators `https://channels.openzeppelin.com/x402/testnet` and `https://channels.openzeppelin.com/x402`.
- Preflight never calls `sendTransaction`.
- Commits: small, each with trailer `Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>`. Before every commit run `find . -path '*/node_modules' -prune -o -name '* 2.*' -print` and delete the iCloud duplicates it lists; stage by explicit path, never `git add -A`.
- Tests: TDD (failing test first), vitest; web unit tests under `apps/web/test/unit/**`, PGlite via `test/helpers/pglite.ts` `testDb()`; Playwright under `apps/web/e2e`. Run package suites with `npm test -w <pkg>`; on this machine web vitest needs `--maxWorkers=1`.

## Review Focus

1. **An agent's `pay` with a missing secret** must return a structured `config` error, not crash the server — test in Task 3.
2. **A denial report with a receipt signed by a key that is not the card's signer** must be rejected (403) and never alert — test in Task 8.
3. **Indexer catch-up after a long gap** must not fire alerts for old payments — "newer than settings row" test in Task 9.
4. **A webhook URL pointing at a private address** (`http://10.0.0.1`, `http://localhost`) must be refused unless `MOORING_RESOLVER_ALLOW_LOCAL=1` — test in Task 10.
5. **Pubnet without the flag** on every entry point (`pay()`, CLI commands, kit, MCP, web build) must fail with `pubnet_locked` before any network call — tests in Tasks 13, 14, 15.

---

# PR D — `feat/w4-mcp`

### Task 1: `explainDenial` in the client, CLI uses it, version bumps

**Files:**
- Create: `packages/x402-client/src/explain.ts`, `packages/x402-client/test/explain.test.ts`
- Modify: `packages/x402-client/src/index.ts` (export `explainDenial`, `Explanation`), `packages/x402-client/package.json` (0.5.0), `packages/cli/package.json` (0.5.0), `packages/cli/src/index.ts` (`.version("0.5.0")`; `pay` catch block), `packages/cli/test/cli.test.ts`, `packages/create-mooring-agent/package.json` (0.2.0), `packages/create-mooring-agent/template/package.json` (`^0.5.0`), `packages/create-mooring-agent/test/scaffold.test.ts` if it asserts the dep range, `package-lock.json` (`npm install --package-lock-only`).

**Interfaces:**
- Consumes: `CardPolicyDenied`, `GuardDenied`, `PaymentError` (`src/denial.ts`), `cardDenialFromText`, `classifySellerRefusal` (`src/denial-from-sim.ts`, internal), `allowMerchantUrl`, `DEFAULT_APP_URL`.
- Produces:
  ```ts
  export type ExplanationCode = DenialReason | GuardReason | "seller_refused" | "agent_unfunded" | "sequence_conflict" | "unconfirmed" | "not_payable" | "pubnet_locked" | "rpc_required" | "invalid_network" | "unknown";
  export type Explanation = { code: ExplanationCode; stage?: DenialStage | "guard" | "seller" | "network" | "config"; title: string; cause: string; fix: string; fixUrl?: string; retry: "never" | "after_owner_action" | "later" | "now" };
  export function explainDenial(input: Error | { code: string; card?: string; merchant?: DeniedMerchant; appUrl?: string; detail?: string }): Explanation;
  ```

- [ ] **Step 1: Write failing tests** in `test/explain.test.ts`: one `it` per code in the table below asserting `code`, `retry`, that `title` is one line and `fix` non-empty; `not_allowlisted` with `card` + `merchant.url` gives `fixUrl === allowMerchantUrl(DEFAULT_APP_URL, card, url)`; a `CardPolicyDenied({reason:"over_budget", stage:"simulate"})` instance maps to `over_budget`/`after_owner_action`; a `GuardDenied("daily_cap", …)` maps to `daily_cap`/`stage:"guard"`/`retry:"later"`; `PaymentError` with `detail "seller_refused: …"` → `seller_refused`/`retry:"later"`; `detail "agent_unfunded…"` → `agent_unfunded`/`fix` mentions friendbot on testnet; `kind:"unconfirmed"` → `unconfirmed`/`retry:"never"` and `cause` says the money may have moved; a plain `Error("something else")` → `unknown`.

  Retry table: frozen/cancelled/expired/not_allowlisted/over_per_tx_cap/over_budget/wrong_token/insufficient_balance → `after_owner_action` (over_budget's fix mentions the period reset); bad_signature/wrong_context → `never`; stopped → `after_owner_action` (fix: `mooring resume`); daily_cap/total_cap/max_per_tx → `later`; seller_refused/not_payable → `later`; agent_unfunded → `after_owner_action`; sequence_conflict → `now`; unconfirmed → `never`; pubnet_locked/rpc_required/invalid_network → `after_owner_action` with `stage:"config"`; unknown → `later`.
- [ ] **Step 2:** `npm test -w @mooring-live/x402-client -- explain` → FAIL (module not found).
- [ ] **Step 3: Implement** `explain.ts`: a `const TABLE: Record<ExplanationCode, Omit<Explanation,"code"|"fixUrl">>` plus a classifier for `Error` inputs (instanceof checks first, then `detail` prefixes `seller_refused:`, `not_payable:`, `agent_unfunded`, `sequence_conflict`, then `cardDenialFromText(message, "simulate", {})` for free text, else `unknown`). `fixUrl` only for `not_allowlisted` with a card and merchant URL. Export from `index.ts`.
- [ ] **Step 4:** tests pass. Commit `x402-client: explainDenial — one table for every refusal the client can produce`.
- [ ] **Step 5: CLI** — in the `pay` catch block, print `explainDenial(err)` as `Refused: <title>` / `<cause>` / `Next: <fix>` / `Allow it: <fixUrl>` (when present) for `GuardDenied`, `CardPolicyDenied` and the `agent_unfunded` branch; keep exit codes exactly (2, 2, 1) and keep the first line of the existing guard output (`refused before signing: …`) as the first line for `GuardDenied`. Update `cli.test.ts` expectations. Bump versions (client/CLI 0.5.0, kit 0.2.0, template `^0.5.0`), `.version("0.5.0")`, lockfile.
- [ ] **Step 6:** `npm test -w @mooring-live/cli` and `npm test -w create-mooring-agent` pass; `npm run typecheck` clean. Commit `cli 0.5.0: refusals explained through explainDenial; client 0.5.0, kit 0.2.0`.

### Task 2: `packages/mcp` — package, config, pure tools (`explain_denial`, `card_status`, `list_services`)

**Files:**
- Create: `packages/mcp/package.json`, `packages/mcp/tsconfig.json`, `packages/mcp/vitest.config.ts` (or `"test": "vitest run"` using the root pattern of sibling packages), `packages/mcp/src/config.ts`, `packages/mcp/src/tools.ts`, `packages/mcp/src/format.ts`, `packages/mcp/test/config.test.ts`, `packages/mcp/test/tools.test.ts`, `packages/mcp/test/fixtures/directory.json` (trim of `apps/web/test/fixtures/directory/mooring-seller.json` shape → use the `DirectoryResponse` shape `{network, fetchedAt, sources, items, other}` with two payable items, one `kind:"mcp"`).
- Modify: root `package.json` `build` script (add `npm run build -w @mooring-live/mcp` after the CLI), `.github/workflows/ci.yml` only if the `scripts` job lists packages explicitly (check; otherwise nothing).

**Interfaces:**
- Consumes: from `@mooring-live/x402-client`: `readCardInfo`, `readMerchants`, `explainDenial`, `formatUsdc`, `CardInfo`, `Receipt`; from `./node`: `fileGuard`, `defaultStateDir`, `loadGuardConfig`, `readReceipts`, `appendReceipt`, `parseGuardConfig`, `guardCapsFromEnv`.
- Produces:
  ```ts
  // config.ts
  export type McpConfig = { card: string; agentSecret?: string; network: StellarNetwork; rpcUrl?: string; appUrl: string; stateDir: string; caps: GuardCaps; reportDenials: boolean; allowPubnet: boolean };
  export function configFromEnv(env: Record<string, string | undefined>, home?: string): McpConfig; // throws Error with a one-line message; never includes the secret in the message
  // tools.ts
  export type ToolDeps = { config: McpConfig; fetch: typeof fetch; readCardInfo; readMerchants; guard: Guard; readReceipts(stateDir, opts): Receipt[]; appendReceipt(stateDir, r): void; pay: typeof pay; now?: () => number };
  export type ToolResult<T> = { ok: true; data: T } | { ok: false; denial: Explanation } | { ok: false; error: "transport" | "config"; message: string };
  export function createMooringTools(deps: ToolDeps): { listServices(args: ListServicesArgs): Promise<ToolResult<ListServicesOut>>; cardStatus(): Promise<ToolResult<CardStatusOut>>; pay(args: PayArgs): Promise<ToolResult<PayOut>>; explainDenial(args: { code?: string; text?: string }): ToolResult<Explanation> };
  export const ListServicesArgs = z.object({ query: z.string().optional(), limit: z.number().int().min(1).max(100).default(20) }); // also PayArgs, output schemas CardStatusOut, ListServicesOut, PayOut (zod 4)
  ```
  Output shapes exactly as spec §1.2 (with `recentReceipts`, `payable`, `method?`).

- [ ] **Step 1: Failing tests** `config.test.ts`: minimal env (`MOORING_CARD` only) → `network` testnet, `appUrl` default, `caps.dailyCap === "1"` (string USDC, see `parseGuardConfig`), `reportDenials true`, `agentSecret undefined`; `MOORING_REPORT_DENIALS=0` → false; invalid card → throws with message containing `MOORING_CARD`; a secret of wrong shape → throws, message does not contain the value; `MOORING_DAILY_CAP=0.5` → `"0.5"`. `tools.test.ts` (fake deps, fixture directory served by a fake `fetch`): `explainDenial({code:"not_allowlisted"})` ok; `listServices({})` returns both items with `payable` false for the `mcp` one and `allowed` true for the one whose `payTo` is in the fake merchants; `listServices({query:"quote"})` filters; unreachable app → `ok:true, services: []` with `note`; `cardStatus()` renders bigint `CardInfo` to decimal strings, `state:"active"`, `period.resetsAt` ISO from `period.start + period_duration`, `recentReceipts` has at most 5 without `sig`, guard snapshot fields; `cardStatus` with RPC failure → `error:"transport"`.
- [ ] **Step 2:** `npm test -w @mooring-live/mcp` → FAIL.
- [ ] **Step 3: Implement** package skeleton (`"name": "@mooring-live/mcp"`, `"version": "0.1.0"`, `"type": "module"`, `"bin": {"mooring-mcp": "dist/index.js"}`, `"files": ["dist","README.md"]`, `"engines": {"node": ">=20"}`, deps per Global Constraints, `"@mooring-live/x402-client": "0.5.0"` as a workspace dep the way the CLI declares it), `config.ts`, `format.ts` (`usdc(bigint)` via `formatUsdc`, `isoFromUnix`), `tools.ts` for the three pure tools (`pay` stub throws "Task 3" is NOT acceptable — implement `pay` in Task 3; here export the type and leave `pay` out of the returned object until Task 3 adds it).
- [ ] **Step 4:** tests pass; `npm run build -w @mooring-live/mcp` works; root `npm run build` includes it. Commit `mcp: package, env config, card_status / list_services / explain_denial tools`.

### Task 3: `pay` tool, stdio server, smoke test, README

**Files:**
- Create: `packages/mcp/src/server.ts`, `packages/mcp/src/index.ts` (bin), `packages/mcp/src/deps.ts` (real deps wiring), `packages/mcp/test/pay-tool.test.ts`, `packages/mcp/test/stdio.test.ts`, `packages/mcp/README.md`.
- Modify: `packages/mcp/src/tools.ts` (add `pay`), `packages/mcp/package.json` (devDep `@modelcontextprotocol/client` ^2.6).

**Interfaces:**
- Consumes: `createMooringTools` (Task 2); client `pay()`, `GuardDenied`, `CardPolicyDenied`, `PaymentError`, `Keypair`.
- Produces: `createServer(tools, meta: {version}): McpServer` registering four tools with `inputSchema`/`outputSchema` from Task 2 and handlers that return `{ content: [{type:"text", text}], structuredContent, isError? }`; `main()` in `index.ts`: `configFromEnv(process.env)` → real deps → `server.connect(new StdioServerTransport())`; config errors → stderr + exit 1.

- [ ] **Step 1: Failing tests** `pay-tool.test.ts` (fake `pay`): settled → `ok:true` with `protocol`, `amount` decimal, `txHash`, `status`, `body` text, `receiptId`, `truncated:false`; body > 16 KiB → truncated to 16 384 chars and `truncated:true`; fake `pay` throwing `GuardDenied` → `ok:false, denial.code "daily_cap"`; `CardPolicyDenied` → `denial.code` + `fixUrl` for not_allowlisted; `PaymentError` seller_refused → `denial.code "seller_refused"`; fetch `TypeError` → `error:"transport"`; no `agentSecret` in config → `error:"config"` and the fake `pay` never called; the receipt sink (`appendReceipt`) called once on settled; `MOORING_NETWORK=stellar:pubnet` without `allowPubnet` → `denial.code "pubnet_locked"` without calling `pay`; the returned object never contains the secret (JSON.stringify check). `stdio.test.ts`: build first (`npm run build -w @mooring-live/mcp` in `beforeAll` if `dist` missing), spawn `node dist/index.js` with env `MOORING_CARD=<valid C address>`, `MOORING_HOME=<tmp>`, `MOORING_APP_URL=http://127.0.0.1:<port of a fixture server>`; with `@modelcontextprotocol/client` `StdioClientTransport`, `listTools()` returns exactly `list_services, card_status, pay, explain_denial`; `callTool explain_denial {code:"over_budget"}` returns `structuredContent.code === "over_budget"`; stdout carried nothing but protocol (the client would fail otherwise); a run with `MOORING_CARD=bad` exits 1 and stderr mentions `MOORING_CARD`.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: Implement** `pay` in tools (guard from deps, `onReceipt → appendReceipt`, `report` left for PR E), `server.ts`, `index.ts`, `deps.ts` (`fileGuard({stateDir, caps})`, `readCardInfo`/`readMerchants` bound to `rpcUrl`/passphrase for the network — on testnet default RPC `https://soroban-testnet.stellar.org`; pubnet handled by the lock in config for now), README (setup via `claude mcp add --env MOORING_CARD=… --env MOORING_AGENT_SECRET=… --transport stdio mooring -- npx -y @mooring-live/mcp`, `.mcp.json` form with `${MOORING_CARD}` expansion, env table, tool table, what `pay` sends and never sends).
- [ ] **Step 4:** all mcp tests pass, pristine output. Commit `mcp: pay tool, stdio server and smoke test`.

### Task 4: Skill, `.mcp.json.example`, docs

**Files:**
- Create: `skills/mooring/SKILL.md`, `.mcp.json.example`, `docs/mcp.md`.
- Modify: `README.md` (a "Use a card from Claude Code (MCP)" block in Quickstart after the kit block; Documentation list gets `docs/mcp.md`), `docs/x402-integration.md` (`explainDenial` paragraph in the denial section), `CLAUDE.md` nothing yet (Task 18).

- [ ] **Step 1:** Write `SKILL.md` with frontmatter `name: mooring`, `description: Pay x402 and MPP APIs from a budgeted Mooring card through the @mooring-live/mcp tools; use when an agent must buy API calls within an on-chain allowance.` Sections: When to use · Setup (both forms, env table; Node ≥ 20; `npx skills add berkay1532/mooring --skill mooring -a claude-code`) · Flow (`card_status` → `list_services` → `pay` → on `ok:false` `explain_denial` and follow `retry`) · Rules (never ask the user for the agent secret in chat; never retry `retry:"never"`; stop after two consecutive refusals and report the explanation; stay under the local caps; allowlist changes are the owner's, link `fixUrl`) · Denial table (codes → meaning → retry) · Example transcript (short).
- [ ] **Step 2:** `.mcp.json.example` with `${MOORING_CARD}`, `${MOORING_AGENT_SECRET}`, `${MOORING_NETWORK:-stellar:testnet}`. `docs/mcp.md`: purpose, install, env, tools with input/output shapes, security notes (stdio local only, secret from env, guard defaults, report option arrives in the next release), troubleshooting (`pubnet_locked`, `agent_unfunded`, `config`).
- [ ] **Step 3:** Verify `npx skills add ./ --list` or the CLI's local path form lists `mooring` if the CLI supports local paths (if not, note the GitHub form only); run `node packages/mcp/dist/index.js` with a bad env to confirm the README's error text matches. Commit `docs: mooring skill, MCP guide, README quickstart for Claude Code`.

**PR D close-out:** whole-branch review per the SDD skill, one fix wave, root `npm run build && npm run typecheck && npm test`, PR body from the spec §1, CI green, merge (merge commit).

---

# PR E — `feat/w4-alerts`

### Task 5: Denial reports from the client; CLI, kit and MCP wiring

**Files:**
- Modify: `packages/x402-client/src/pay.ts` (`report` option), `packages/x402-client/src/index.ts` (types), `packages/x402-client/test/pay.test.ts` (new cases), `packages/x402-client/README.md`, `packages/cli/src/index.ts` (`--no-report`, env `MOORING_REPORT_DENIALS`), `packages/cli/test/cli.test.ts`, `packages/cli/README.md`, `packages/create-mooring-agent/template/src/agent.ts` (+ `config.ts` reading `MOORING_REPORT_DENIALS`, `template/.env.example`, `template/README.md`), `packages/mcp/src/tools.ts` + `deps.ts` (pass `report` from config), `packages/mcp/test/pay-tool.test.ts`, `packages/mcp/README.md`, `docs/x402-integration.md`.

**Interfaces:**
- Produces: `PayOptions.report?: { url?: string; fetch?: typeof fetch; onError?: (e: unknown) => void } | false` (default `undefined` = off). When truthy and a receipt with `status:"denied"` is created, `pay()` POSTs `JSON.stringify(receipt)` to `${report.url ?? opts.appUrl ?? DEFAULT_APP_URL}/api/cards/${card}/denials` with `content-type: application/json`, `AbortSignal.timeout(3000)`, not awaited by the caller path that throws (the promise is created before the throw; errors go to `onError` or are swallowed). Settled and failed receipts are never reported.

- [ ] **Step 1: Failing tests** in `pay.test.ts`: with `report: { fetch: spy }` a `CardPolicyDenied` run POSTs exactly once to the expected URL with the receipt body (parse it, `verifyReceipt` passes); a settled run posts nothing; `report` omitted posts nothing; a report fetch that rejects does not change the thrown error and calls `onError`. CLI test: `pay` with default options passes `report` truthy; `--no-report` or env `MOORING_REPORT_DENIALS=0` passes `false`. MCP test: config `reportDenials` false → `report: false`.
- [ ] **Step 2:** FAIL. **Step 3:** implement; kit template: `report` on unless `MOORING_REPORT_DENIALS=0`. READMEs: "What a denial report contains" (card, agent address, payTo, amount, seller URL without query, reason, timestamp, signature) and how to turn it off.
- [ ] **Step 4:** suites pass. Commit `x402-client: opt-in denial reports; cli/kit/mcp report by default with MOORING_REPORT_DENIALS=0 to opt out`.

### Task 6: Schema and store for denials, alert settings, alert log; `applyEvents` returns payments

**Files:**
- Modify: `apps/web/db/schema.sql`, `apps/web/lib/indexer/store.ts`, `apps/web/lib/indexer/tick.ts` (use `.written`), `apps/web/lib/indexer/types.ts` (`Denial`, `AlertSettings`, `AlertLogRow` types), `apps/web/test/unit/indexer-store.test.ts` (or the existing store test file — find it), `apps/web/test/unit/indexer-tick.test.ts`.
- Create: `apps/web/lib/alerts/store.ts`, `apps/web/test/unit/alerts-store.test.ts`.

**Interfaces:**
- Schema additions (idempotent): `denials(id text PK, card text NOT NULL REFERENCES cards(card), ts timestamptz NOT NULL, pay_to text NOT NULL, url text, amount numeric(30,0) NOT NULL, reason text NOT NULL, agent text NOT NULL, received_at timestamptz NOT NULL DEFAULT now())` + index `(card, ts DESC)`; `alert_settings(card text PK REFERENCES cards(card), owner text NOT NULL, email text, email_verified_at timestamptz, webhook_url text, webhook_secret text, threshold_amount numeric(30,0), low_balance numeric(30,0), on_denial boolean NOT NULL DEFAULT true, on_budget80 boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`; `alert_log(id bigserial PK, card text NOT NULL, kind text NOT NULL, dedupe_key text NOT NULL, channel text NOT NULL CHECK (channel IN ('email','webhook')), status text NOT NULL CHECK (status IN ('sent','failed','skipped')), detail text, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (dedupe_key, channel))` + index `(card, created_at DESC)`.
- `applyEvents(...)`: returns `Promise<{ written: number; payments: NewPayment[] }>` where `NewPayment = { eventId, card, direction, counterparty, amount: bigint, ledger, txHash: string | null, ts: Date }` for rows actually inserted (not duplicates). Callers updated.
- `lib/alerts/store.ts`: `insertDenial(sql, d): Promise<boolean>` (false on duplicate id), `listDenials(sql, card, {limit, before?})`, `getAlertSettings(sql, card)`, `upsertAlertSettings(sql, s)` (keeps `webhook_secret` and `created_at`; resets `email_verified_at` to null when `email` changes), `setEmailVerified(sql, card, email)`, `recordAlert(sql, row): Promise<boolean>` (false when `(dedupe_key, channel)` exists), `listAlertLog(sql, card, limit)`, `countAlertsSince(sql, card, kind, since)`.
- `listActivity(sql, card, {limit, cursor, includeDenials?: boolean})`: when `includeDenials`, union denials as items `{ id: "denial:<id>", kind: "denied", ledger: null, txHash: null, ts, amount, counterparty: pay_to, payload: { reason, url, agent }, merchantName }` sorted by `ts DESC, id DESC`; cursor becomes `ts:<iso>:<id>` for mixed queries (keep `ledger:id` cursors accepted for the on-chain-only query).

- [ ] **Step 1: Failing tests** (PGlite): schema loads twice without error; `insertDenial` twice → true then false; `recordAlert` same key+channel twice → true/false, different channel → true; `upsertAlertSettings` preserves secret and resets verification on e-mail change; `applyEvents` returns the inserted payments (and none on a re-apply); `listActivity` with `includeDenials` interleaves by time and pages with the new cursor; without it, output unchanged from the existing tests.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** `npx vitest run --maxWorkers=1 test/unit/indexer* test/unit/alerts-store*` in `apps/web` pass; typecheck. Commit `web(indexer): denials, alert settings and alert log tables; applyEvents returns new payments`.

### Task 7: Owner session — challenge transaction, verify, cookie

**Files:**
- Create: `apps/web/lib/auth/challenge.ts`, `apps/web/lib/auth/session.ts`, `apps/web/lib/auth/handlers.ts`, `apps/web/app/api/auth/challenge/route.ts`, `apps/web/app/api/auth/verify/route.ts`, `apps/web/app/api/auth/session/route.ts`, `apps/web/app/api/auth/logout/route.ts`, `apps/web/lib/auth/client.ts` (browser: `signIn(adapterSign, owner)`, `fetchSession`, `signOut`), `apps/web/test/unit/auth-challenge.test.ts`, `apps/web/test/unit/auth-routes.test.ts`.
- Modify: `apps/web/.env.example` (`MOORING_AUTH_SECRET=` with a comment), `apps/web/test/unit/config.test.ts` only if it enumerates env names.

**Interfaces:**
- `challenge.ts`: `buildChallenge({ owner, secret, networkPassphrase, now }): { xdr: string; expiresAt: string }` — `TransactionBuilder` on `new Account(owner, "0")`... **no**: SEP-10 uses sequence 0 by building on an `Account` whose sequence is `"-1"` so the tx sequence is 0 — use `new Account(owner, "-1")`, fee `"100"`, `timebounds { minTime: now, maxTime: now + 300 }`, `Memo.text("mooring.live")`, one `Operation.manageData({ name: "mooring auth", value: Buffer.concat([nonce32, hmac32]) , source: owner })` where `hmac32 = HMAC-SHA256(secret, `${owner}|${nonce.hex}|${maxTime}`)`. `verifyChallenge({ xdr, secret, networkPassphrase, now }): { owner } | { error: "bad_source" | "bad_sequence" | "bad_op" | "bad_nonce" | "expired" | "bad_signature" | "malformed" }` — checks in that order; signature check with `Keypair.fromPublicKey(owner).verify(tx.hash(), sig)` over the envelope's signatures (any one valid).
- `session.ts`: `issueSession(owner, secret, now): string` (base64url `{owner, exp}` + `.` + HMAC), `readSession(cookie, secret, now): { owner } | null`, cookie name `mooring_owner`, `HttpOnly; Secure (when not localhost); SameSite=Lax; Path=/; Max-Age=86400`.
- `handlers.ts`: `createAuthHandlers({ secret: () => string | undefined, networkPassphrase, now, mockOwner?: string })` → `{ challenge(req), verify(req), session(req), logout(req) }`; missing secret → 503 `{ error: "alerts_disabled" }`; `mockOwner` is set by the route wiring to `MOCK_ADDRESS` **only** when `process.env.NEXT_PUBLIC_WALLET === "mock"`, and `verify` then accepts an unsigned challenge whose source is that address. Rate limit 30/min/IP.
- `client.ts`: `signIn(sign: (xdr, opts) => Promise<string>, owner, networkPassphrase)`: POST challenge → sign → POST verify → `{ owner }`.

- [ ] **Step 1: Failing tests** `auth-challenge.test.ts`: round-trip with a `Buffer.alloc(32, 5)` keypair signing the challenge → `{ owner }`; each error path (different source, sequence ≠ 0, extra op, tampered nonce byte, `now` past maxTime, unsigned); `issueSession`/`readSession` round-trip, tampered token → null, expired → null. `auth-routes.test.ts`: 503 without secret; challenge → verify flow sets the cookie; `session` returns the owner with the cookie and `{ owner: null }` without; `mockOwner` path accepts unsigned for the mock address and rejects unsigned for another address; without `mockOwner` the unsigned mock challenge is rejected.
- [ ] **Step 2:** FAIL. **Step 3:** implement; routes are one-liners wiring `createAuthHandlers` with `config.networkPassphrase` and the mock gate. **Step 4:** pass. Commit `web(auth): owner session from a never-submittable challenge transaction`.

### Task 8: Denials endpoint, owner-aware activity, CSV export

**Files:**
- Create: `apps/web/app/api/cards/[card]/denials/route.ts`, `apps/web/app/api/cards/[card]/activity.csv/route.ts`, `apps/web/lib/alerts/denials.ts` (handler factory), `apps/web/lib/indexer/csv.ts`, `apps/web/test/unit/denials-route.test.ts`, `apps/web/test/unit/activity-csv.test.ts`.
- Modify: `apps/web/lib/indexer/handlers.ts` (`activity` reads the session cookie via an injected `sessionOwner(req): string | null` and passes `includeDenials` when it equals the card's owner), `apps/web/lib/indexer/defaults.ts` (wire `sessionOwner` from `lib/auth/session.ts` + env secret; wire the denials handler deps), `apps/web/test/unit/indexer-routes.test.ts`.

**Interfaces:**
- `lib/alerts/denials.ts`: `createDenialsHandler({ sql, readSigner(card): Promise<string /* G… */>, limiter, now, onStored?(denial): Promise<void> })` → `(req, card) => Response`: body must parse as `Receipt` (`v === 1`), `verifyReceipt`, `receipt.card === card`, `receipt.status === "denied"`, `|now - ts| ≤ 600 s`, `receipt.agent === await readSigner(card)` (convert `CardInfo.signer` bytes with `StrKey.encodeEd25519PublicKey`); responses 400 `malformed`, 403 `bad_signature` / `not_signer` / `wrong_card`, 422 `stale`, 200 `{ stored }`. `readSigner` cached 60 s per card in the wiring. After a `stored: true`, `onStored` runs via `after()` (Task 9 hooks evaluation here).
- `lib/indexer/csv.ts`: `activityCsv(sql, card, { includeDenials, max = 5000 })` → string with header `ts,kind,amount_usdc,counterparty,merchant_name,tx_hash,ledger,details`, oldest first, RFC 4180 quoting (quote when a field contains `,`, `"`, `\n`), ISO UTC `ts`, decimal USDC; `details` = reason for denials, payload summary otherwise (`describe`-like, no JSON blobs). Route: `text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="mooring-<card.slice(0,8)>-activity.csv"`, `Cache-Control: no-store`, same 503/limiter behaviour.

- [ ] **Step 1: Failing tests**: denials route — a receipt signed by seed-1 (the fake `readSigner` returns seed-1's address) with `status:"denied"` → 200 `{stored:true}`, second POST `{stored:false}`; signed by seed-2 → 403 `not_signer`; tampered amount → 403 `bad_signature`; `status:"settled"` → 400; `ts` 20 min old → 422; wrong card → 403. Activity route: anonymous request never includes `denied` rows; request with a session cookie for the card's owner includes them; a cookie for another owner does not. CSV: header exact, quoting of a label with a comma, order oldest-first, denials only with the owner cookie, `Content-Disposition` exact.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** pass. Commit `web: signed denial reports, owner-only denied rows, per-card CSV export`.

### Task 9: Alert evaluation and delivery (e-mail, webhook), hooked into the tick and the denials endpoint

**Files:**
- Create: `apps/web/lib/alerts/evaluate.ts`, `apps/web/lib/alerts/email.ts`, `apps/web/lib/alerts/webhook.ts`, `apps/web/lib/alerts/render.ts`, `apps/web/lib/alerts/run.ts` (ties evaluate → deliver → log), `apps/web/test/unit/alerts-evaluate.test.ts`, `apps/web/test/unit/alerts-deliver.test.ts`.
- Modify: `apps/web/lib/indexer/tick.ts` (after `applyEvents`, call `deps.onPayments?.(payments)`), `apps/web/lib/indexer/handlers.ts`/`defaults.ts` (wire `onPayments` → `runPaymentAlerts`; wire `onStored` → `runDenialAlert`), `apps/web/lib/alerts/denials.ts` (call `onStored`), `apps/web/.env.example` (`RESEND_API_KEY=`, `ALERT_FROM_EMAIL=`, `NEXT_PUBLIC_APP_URL` if not present — check `config.ts` for an app URL constant first).

**Interfaces:**
- `evaluate.ts` (pure): `evaluatePayments({ settings, payments: NewPayment[], info: CardInfo, ownerAddress, now }): AlertEvent[]` and `evaluateDenial({ settings, denial }): AlertEvent[]`, `AlertEvent = { kind: "threshold"|"low_balance"|"budget80"|"denial"|"test"; dedupeKey: string; card: string; data: Record<string, string> }` with the keys from spec §2.5; rules: payments with `ts <= settings.created_at` skipped; `direction === "out"` only; `counterparty === ownerAddress` (withdrawal) never `threshold`; `low_balance` key `low_balance:<card>:<YYYY-MM-DD UTC of now>`; `budget80` key uses `info.period.start`; denial skipped when `reason === "unknown"` or `!settings.on_denial`.
- `render.ts`: `renderAlert(event, ctx: { label: string | null; appUrl: string }): { subject: string; text: string; html: string; webhookBody: object }` — subject `[Mooring] <title> — <label or card.slice(0,4)…card.slice(-4)>`; guard reasons titled "Stopped by the agent's local limits".
- `email.ts`: `sendEmail({ apiKey, from, to, subject, text, html, fetch, timeoutMs = 5000 })` → `{ ok: true; id } | { ok: false; detail }` via `POST https://api.resend.com/emails`.
- `webhook.ts`: `sendWebhook({ url, secret, event, body, fetch, timeoutMs = 5000 })` → POST JSON with `X-Mooring-Event`, `X-Mooring-Signature: sha256=<hex hmac of the raw body>`, `X-Mooring-Delivery: <dedupeKey>`; `{ ok, status, detail }`.
- `run.ts`: `runPaymentAlerts(deps, payments)` groups by card, loads settings (skip cards without a row), reads `info` once per card (`readInfo`), evaluates, and for each event and configured channel: `recordAlert(... status:"skipped")` first with the dedupe key — if it returns false, skip; else deliver and update the row to `sent`/`failed` with `detail`; e-mail only when `email_verified_at` is set. `runDenialAlert(deps, denial)` likewise. Never throws; logs via `deps.log`.

- [ ] **Step 1: Failing tests** `alerts-evaluate.test.ts`: each rule fires/doesn't per the table (threshold ≥, withdrawal excluded, older-than-settings excluded, low_balance key by day, budget80 at exactly 80 %, denial `unknown` skipped, `on_denial false` skipped). `alerts-deliver.test.ts` (PGlite + fake fetch): the Resend request shape (URL, bearer header present but value not asserted, `from/to/subject/text/html`), webhook signature verifies with the secret, timeout → `failed` row with detail, dedupe: second run with the same payments records nothing new, unverified e-mail → `skipped` row with detail `email_unverified`, a card without settings → no rows.
- [ ] **Step 2:** FAIL. **Step 3:** implement; tick/handler wiring behind `after()` where a request exists and awaited inside `tick` when called from the cron route (the cron has budget). **Step 4:** pass. Commit `web(alerts): threshold, low balance, 80 % budget and refusal alerts by e-mail and webhook`.

### Task 10: Alert settings API — get/put, confirm e-mail, test, log

**Files:**
- Create: `apps/web/lib/alerts/settings.ts` (handler factory + validation), `apps/web/app/api/cards/[card]/alerts/route.ts` (GET, PUT), `apps/web/app/api/cards/[card]/alerts/test/route.ts`, `apps/web/app/api/cards/[card]/alerts/log/route.ts`, `apps/web/app/api/alerts/confirm/route.ts`, `apps/web/test/unit/alerts-settings.test.ts`.
- Modify: `apps/web/lib/indexer/defaults.ts` or a new `apps/web/lib/alerts/defaults.ts` for wiring.

**Interfaces:**
- `createAlertSettingsHandlers({ sql, secret, sessionOwner(req), cardOwner(card): Promise<string | null> /* indexer row, else readInfo */, send: { email, webhook }, isPrivateHost(url): Promise<boolean> /* reuse lib/merchants/resolve's private-address check; find and export it */, allowLocal: boolean, limiter, now, appUrl })` → `{ get, put, test, log, confirm }`.
- PUT body: `{ email?: string | null; webhookUrl?: string | null; thresholdUsdc?: string | null; lowBalanceUsdc?: string | null; onDenial: boolean; onBudget80: boolean }`; 401 without session, 403 when the session owner ≠ card owner, 400 `{ error: "invalid_email" | "invalid_webhook" | "private_webhook" | "invalid_amount" }`; response = settings view `{ card, email, emailVerified, webhookUrl, webhookSecret?: string /* only in the PUT that created it */, thresholdUsdc, lowBalanceUsdc, onDenial, onBudget80 }`; a changed e-mail triggers one confirmation mail with link `${appUrl}/api/alerts/confirm?token=<base64url(card|email|exp).hmac>` (24 h); confirmation mails limited to 3 per address per day (`countAlertsSince` with kind `confirm` logged in `alert_log`, channel `email`). `test` sends a `test` event to each configured (verified) channel, 5 per card per day → 429. `confirm` sets `email_verified_at` when the token verifies and the stored e-mail matches, then redirects (302) to `${appUrl}/cards?alerts=confirmed` (or renders a one-line page if the app has no query handling). `log` returns the last 20 rows.

- [ ] **Step 1: Failing tests**: all status codes above with PGlite + fake session; `private_webhook` for `http://10.0.0.1/x` and `http://localhost/x` unless `allowLocal`; the webhook secret appears only in the first PUT response and never in GET; confirmation mail sent once per e-mail change, token round-trip sets `email_verified_at`, tampered token → 400; test alert 429 on the sixth call.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** pass. Commit `web(alerts): owner-only settings API with e-mail confirmation, test alerts and delivery log`.

### Task 11: UI — Alerts panel, sign-in, denied rows, CSV link; Playwright

**Files:**
- Create: `apps/web/components/cards/AlertsSection.tsx`, `apps/web/lib/query/alerts.ts` (hooks `useOwnerSession`, `useAlertSettings`, `useAlertLog`, mutations), `apps/web/test/unit/alerts-section.test.tsx`, `apps/web/e2e/alerts.spec.ts`.
- Modify: `apps/web/components/cards/CardDetails.tsx` (render `AlertsSection` after `AgentSection`), `apps/web/components/cards/ActivitySection.tsx` ("Export CSV" link to `/api/cards/<card>/activity.csv` in the section head; `denied` rows: red "Refused" pill, reason text, merchant name/host, amount; `describeActivity` learns `denied`), `apps/web/lib/indexer/client.ts` (`fetchActivity` sends `credentials: "same-origin"`), `apps/web/test/unit/activity-section.test.tsx` (find the existing one), `apps/web/lib/query/keys.ts`, `docs/web-app.md` (Task 12 writes text; here only code).

- [ ] **Step 1: Failing unit tests**: `AlertsSection` hidden when the session endpoint answers 503; shows "Sign in to manage alerts" when `{owner:null}`; after sign-in shows the form with existing values; Save calls PUT with the parsed body; webhook secret shown once with a copy button after the first save; "pending confirmation" badge when `emailVerified` false and a "Resend" button; last 5 log rows rendered with relative time; `ActivitySection` renders a `denied` item with "Refused" and the reason, and the CSV link href.
- [ ] **Step 2:** FAIL. **Step 3:** implement with the shared classes from `PolicySection.tsx` and `ui/Modal` patterns; form a11y (labels, `aria-describedby` for errors). **Step 4:** unit tests pass (`--maxWorkers=1`), `npx tsc -p apps/web`.
- [ ] **Step 5: Playwright** `alerts.spec.ts`: stub `/api/auth/*`, `/api/cards/*/alerts*`, `/api/cards/*/activity*`; mock wallet; flow: open a card → Alerts → Sign in (mock adapter) → form → save → secret shown → log row; a second test checks the activity feed shows a refused row and the CSV link; axe check on the panel. Follow `apps/web/e2e/directory.spec.ts` for the stub style. Commit `web(ui): alerts panel with owner sign-in, refused rows and CSV export in the activity feed`.

### Task 12: Scheduler workflow and docs for alerts

**Files:**
- Create: `.github/workflows/indexer-tick.yml`, `docs/alerts.md`.
- Modify: `docs/indexer.md` (denials table, 5-minute schedule, `applyEvents` return), `docs/web-app.md` (Alerts section, CSV, refused rows, sign-in explanation), `docs/x402-integration.md` (report option), `apps/web/.env.example` (final env list with comments), `README.md` Documentation list.

- [ ] **Step 1:** Workflow: `on: schedule: - cron: "*/5 * * * *"` + `workflow_dispatch`; one job, `curl --fail --silent --show-error -H "Authorization: Bearer ${{ secrets.CRON_SECRET }}" "${{ vars.MOORING_APP_URL || 'https://app.mooring.live' }}/api/indexer/tick"`; `concurrency: indexer-tick`; `timeout-minutes: 3`. Note in the file header that GitHub may delay schedules by minutes.
- [ ] **Step 2:** `docs/alerts.md`: what alerts exist and when they fire (table from spec §2.5), owner setup (sign in with the wallet, confirm e-mail, webhook secret and a Node verification snippet using `crypto.createHmac`), operator setup (Vercel env `MOORING_AUTH_SECRET` ≥ 32 random bytes, `RESEND_API_KEY`, `ALERT_FROM_EMAIL`, Resend domain records for `mooring.live`; GitHub repo secret `CRON_SECRET`), what agents send in denial reports and how to opt out, limits (no retries; the log shows failures), privacy (owner-only), troubleshooting.
- [ ] **Step 3:** Other docs edits; `npx markdownlint` is not installed — just proofread. Commit `docs: alerts guide, indexer updates, 5-minute tick schedule`.

**PR E close-out:** whole-branch review, one fix wave, root verify (`npm run build && npm run typecheck && npm test`; `apps/web`: vitest `--maxWorkers=1`, `next build`, Playwright per the memory's build-once recipe), PR body from spec §2, CI green, merge. After merge the controller runs `npm run db:migrate -w apps/web` against the production database (additive statements only) — it uses `.env.local` via `tsx --env-file-if-exists`, never prints the URL.

---

# PR F — `feat/w4-pubnet`

### Task 13: Network gate in the client

**Files:**
- Create: `packages/x402-client/src/network.ts`, `packages/x402-client/test/network.test.ts`.
- Modify: `packages/x402-client/src/index.ts` (export `resolveNetwork`, `NetworkConfig`, `PubnetLocked`, `USDC_BY_NETWORK`, `FACILITATOR_BY_NETWORK`), `packages/x402-client/src/pay.ts` + `src/client.ts` + `src/create.ts` + `src/card.ts` callers (route network/rpc/passphrase/usdc resolution through `resolveNetwork(opts, process.env)` — in the browser `process.env` may be undefined: guard with `typeof process !== "undefined" ? process.env : {}`), `src/explain.ts` (codes already present from Task 1), `test/pay.test.ts` (pubnet cases), `packages/x402-client/README.md`.

**Interfaces:**
- ```ts
  export class PubnetLocked extends Error { code: "pubnet_locked" | "rpc_required" | "invalid_network" }
  export const USDC_BY_NETWORK: Record<StellarNetwork, string>; export const FACILITATOR_BY_NETWORK: Record<StellarNetwork, string>;
  export const EXPLORER_BY_NETWORK: Record<StellarNetwork, string>; // https://stellar.expert/explorer/testnet | /public
  export type NetworkConfig = { network: StellarNetwork; passphrase: string; rpcUrl: string; usdc: string; facilitatorUrl: string; explorerBase: string };
  export function resolveNetwork(input: { network?: string; rpcUrl?: string; allowPubnet?: boolean; usdc?: string }, env?: Record<string, string | undefined>): NetworkConfig;
  ```
  Rules: `network` default `stellar:testnet`; unknown → `invalid_network`; pubnet and not (`allowPubnet` or `env.MOORING_ALLOW_PUBNET === "1"`) → `pubnet_locked` with the spec's message; pubnet without `rpcUrl` (and no `env.MOORING_RPC_URL`) → `rpc_required`; testnet `rpcUrl` default `https://soroban-testnet.stellar.org`.

- [ ] **Step 1: Failing tests**: the table above; `pay()` on pubnet without the flag throws `PubnetLocked` **before** any fetch (fetch spy not called); with flag and rpc, `pay()` proceeds (fake 402 path) and uses the pubnet USDC for MPP when `usdc` unset; `explainDenial(new PubnetLocked("pubnet_locked"))` → `code pubnet_locked`.
- [ ] **Step 2:** FAIL. **Step 3:** implement, keep `KNOWN_DEPLOYMENTS`/`deploymentFor` unchanged for factory/wasm. **Step 4:** pass. Commit `x402-client: resolveNetwork — stellar:pubnet behind MOORING_ALLOW_PUBNET with an explicit RPC`.

### Task 14: CLI gate and `mooring preflight`

**Files:**
- Create: `packages/cli/src/preflight.ts`, `packages/cli/test/preflight.test.ts`.
- Modify: `packages/cli/src/index.ts` (`--allow-pubnet` on `status`, `pay`, `create`, `guard`, `preflight`; all go through `resolveNetwork`; new `preflight` command), `packages/cli/README.md`, `packages/cli/test/cli.test.ts` (pubnet lock exit 1 with the message; `--allow-pubnet` without `--rpc` → `rpc_required`).

**Interfaces:**
- `preflight.ts`: `runPreflight(opts: { network: NetworkConfig; card?: string; merchant?: string; amount?: string; agent?: Keypair; facilitatorUrl: string; ozApiKey?: string }, deps: PreflightDeps): Promise<PreflightReport>` with `PreflightDeps = { rpc: { getHealth(), getLatestLedger(), getFeeStats(), simulateTransaction(tx) }, fetch, readCardInfo, readMerchants, buildCardTransfer, signCardAuthEntries, now }`; `PreflightReport = { network, chain: { ok, latestLedger?, protocolVersion?, inclusionFee?: { p50, p90, max }, error? }, asset: { address, name?, symbol?, decimals?, ok, error? }, facilitator: { url, ok, reachable, status, kinds?: string[], latencyMs, note? }, flow?: { mode: "lower_bound" | "enforcing" | "skipped", precheck?: string | null, minResourceFee?: string, signers?: string[], refusal?: Explanation, feeEstimateStroops?: string, feeEstimateXlm?: string, note?: string }, ok: boolean }`; `renderPreflight(report): string` Markdown.
  Asset reads: simulate `decimals()`, `name()`, `symbol()` on the SAC with `new Account(throwawayKeypair.publicKey(), "0")` as source. Facilitator: `GET ${url}/supported` with `Authorization: Bearer ${ozApiKey}` when set; 401 → `reachable: true, ok: true, note: "API key required"`. Flow per spec §3.2 (lower bound vs enforcing with `--agent-secret-env`, default `AGENT_SECRET` if set). `ok` is false only when an attempted section errored; a card refusal is reported, not a failure.
- CLI: `preflight [--network] [--rpc] [--allow-pubnet] [--card] [--merchant] [--amount] [--facilitator] [--agent-secret-env <name>] [--json]`; exit 0 when `report.ok`, else 1.

- [ ] **Step 1: Failing tests** with fake deps: all four sections on testnet with a card (enforcing when an agent is given: `signCardAuthEntries` called, second simulate called); lower bound without agent; pubnet without card → `flow.mode "skipped"` and the note quotes `33 926` and `49 380`; facilitator 401 → ok; RPC health throwing → `chain.ok false`, `report.ok false`; `renderPreflight` includes section headers and the mode label; CLI exit codes; `--json` prints the report.
- [ ] **Step 2:** FAIL. **Step 3:** implement; the real `rpc` deps come from `@stellar/stellar-sdk` `rpc.Server` (`getHealth`, `getLatestLedger`, `getFeeStats`, `simulateTransaction`). **Step 4:** pass. Commit `cli: preflight — simulation-only fee and flow report; pubnet behind --allow-pubnet`.

### Task 15: Kit and web pubnet gating

**Files:**
- Modify: `packages/create-mooring-agent/src/index.ts` (`NETWORKS` both; pubnet needs `MOORING_ALLOW_PUBNET=1` in the scaffolder's env else the lock message), `packages/create-mooring-agent/template/src/config.ts` (pubnet branch live: `MOORING_RPC_URL` required, `Networks.PUBLIC`, explorer `public`; `MOORING_ALLOW_PUBNET` checked), `template/.env.example`, `template/README.md`, `packages/create-mooring-agent/README.md`, `packages/create-mooring-agent/test/scaffold.test.ts`; `apps/web/lib/config.ts` (validate network; pubnet without `NEXT_PUBLIC_ALLOW_PUBNET=1` → whole testnet fallback + `networkWarning`; with the flag allow empty factory), `apps/web/components/layout/NetworkBanner.tsx` (new), `apps/web/app/layout.tsx` (render the banner under the header when `config.networkWarning || config.network === "stellar:pubnet"`), the wizard's create step (disable with a note when `!config.factory`), `apps/web/lib/indexer/handlers.ts` (`enabled` false → 503 `no_factory` when factory empty), `apps/web/test/unit/config.test.ts`, `apps/web/test/unit/network-banner.test.tsx` (new), `docs/web-app.md`.

- [ ] **Step 1: Failing tests**: kit — `--network stellar:pubnet` without the env prints the lock message and exits 1; with env scaffolds and the template `config.ts` throws `rpc_required` when `MOORING_RPC_URL` unset (run the template's `readEnv` via the existing e2e harness or a unit import); web config — pubnet without flag → testnet values + warning; pubnet with flag and empty factory → `factory === ""`, banner text present; indexer handler 503 `no_factory`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** pass. Commit `kit 0.2.0 + web: stellar:pubnet behind a flag, banner when the factory is not deployed`.

### Task 16: W3 backlog batch

**Files:**
- Modify: `packages/x402-client/src/node/lock.ts` + `test/node-file-guard.test.ts` (T6: write an owner token into the lock file; a stale takeover re-reads the file and only removes it if the token is unchanged — rename-before-delete), `packages/x402-client/src/pay.ts` + `test/pay.test.ts` (T7 per spec §3.5: `sequence_conflict` retry only on a 402 whose text matches the bad-sequence pattern; a 5xx with that text → `PaymentError kind:"unconfirmed"` and the guard commit "settled"), `packages/x402-client/test/denial-from-sim.test.ts` (T10b: one test per `classifySellerRefusal` branch and per `cardDenialFromText` stage), `apps/seller/src/verify-auth.ts` + `test/mpp-card-charge.test.ts` (skip signature verification only for the payer's own auth entry — the entry whose address is the credential's DID address — verify every other G… entry).

- [ ] **Step 1:** Failing tests for each of the four. **Step 2:** FAIL. **Step 3:** implement. **Step 4:** pass (client, seller). Commit `x402-client, seller: stale-lock token, sequence_conflict only on 402, refusal classifier tests, narrowed signature skip`.

### Task 17: Mainnet runbook and docs

**Files:**
- Create: `docs/mainnet-runbook.md`.
- Modify: `docs/seller.md` (pubnet env row: `STELLAR_NETWORK=stellar:pubnet`, `FACILITATOR_URL=https://channels.openzeppelin.com/x402`, mainnet `OZ_API_KEY`, `SOROBAN_RPC_URL` required), `docs/x402-integration.md` (network gate + preflight section), `packages/cli/README.md` (preflight examples), `docs/web-app.md` (pubnet banner), `README.md` Documentation list.

- [ ] **Step 1:** Write the runbook per spec §3.4 with a go/no-go checklist and an "Appendix: preflight reports" placeholder section that Task 18 fills. Every step names the command or the Vercel/DNS screen. State plainly at the top: not executed; the audit precedes it.
- [ ] **Step 2:** Docs edits. Commit `docs: mainnet runbook draft, pubnet rows, preflight guide`.

### Task 18: Evidence and closing docs

**Files:**
- Modify: `docs/testnet.md` (new section "Week 4 (2026-12-xx)"), `docs/instaward-evidence.md` (new "Second month (Instaward #2, approved 2026-11-23)" section mapping SOW §6.1 D1/D2/D3 rows to PRs, hashes, files, screenshots, with "owner-side, pending" marks where applicable), `docs/mainnet-runbook.md` appendix, `CLAUDE.md` Progress paragraph (W3 Part C merged, W4 PRs, publish state), `README.md` Status line.
- Create: `docs/loom-script.md`.

- [ ] **Step 1 (controller-run, not a subagent):** with the seller running locally against the real OZ facilitator (recipe in `.superpowers/sdd/2026-11-26-w3-mpp-guards-kit/progress.md` Task 17 lines) and the built MCP server: a stdio client script in the scratchpad calls `card_status`, `list_services`, `pay` (seller `/quote` and `/quote/mpp`), then `pay` against a merchant not on the allowlist → `explain_denial`; record hashes, outputs (secrets redacted), the denial report landing locally (`npm run dev` of apps/web with `.env.local`, which already has the production `DATABASE_URL`; run `db:migrate` first) and the webhook delivery to a local receiver (label "local"). Run `mooring preflight` on testnet with the cli card (enforcing, `AGENT_SECRET` from `stellar keys show` in a subshell) and on pubnet against `https://mainnet.sorobanrpc.com` (chain/asset/facilitator; flow skipped). Capture `mooring pay --network stellar:pubnet …` without the flag → lock message. Export the CSV for the cli card.
- [ ] **Step 2:** Write the sections; `docs/loom-script.md` = a 3-minute script (0:00 landing → 0:30 create card in the app → 1:00 `claude mcp add` + `card_status` → 1:30 `pay` from Claude Code → 2:15 refused payment + alert e-mail → 2:45 activity feed + CSV).
- [ ] **Step 3:** Commit `docs: week-4 evidence, second-month evidence index, Loom script, progress`.

**PR F close-out:** whole-branch review, one fix wave, root verify, PR body from spec §3–§4, CI green, merge. Then the closing report to the owner with the rulings list and the owner steps (Vercel env, Resend, GitHub secret, `npm publish` ×4, W3 leftovers, Loom).
