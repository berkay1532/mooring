// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CARD = "CBI3L3KLF63F2I72ZGHVC766JZCDPBCTLQVLP7X36G5MB3DVD62CV7RY";
const OWNER = "GBXKAJETATENTZ2TAYVBYGOCNUWRRJHSIKUC2NPWKYN7ZULYHKJHTGIR";

const query = vi.fn(async () => [] as unknown[]);
vi.mock("@neondatabase/serverless", () => ({ neon: () => ({ query }) }));

describe("the indexer's production wiring", () => {
  beforeEach(() => {
    vi.resetModules();
    query.mockClear();
    vi.stubEnv("DATABASE_URL", "db.example");
    vi.stubEnv("MOORING_INDEXER_DISABLED", "");
    vi.stubEnv("CRON_SECRET", "cron");
    vi.stubEnv("MOORING_AUTH_SECRET", "x".repeat(64));
  });
  afterEach(() => vi.unstubAllEnvs());

  /** The status and body of every database-backed route, as this build serves them. */
  async function answers() {
    const { denialsHandler, indexerHandlers } = await import("../../lib/indexer/defaults");
    const { alertSettingsHandlers } = await import("../../lib/alerts/defaults");
    const h = indexerHandlers();
    const ctx = { params: Promise.resolve({ card: CARD, payTo: OWNER }) };
    const req = (path: string, init?: RequestInit) => new Request(`http://app.local${path}`, init);
    const post = { method: "POST", body: "{}" };
    const responses = await Promise.all([
      h.cards(req(`/api/cards?owner=${OWNER}`)),
      h.activity(req(`/api/cards/${CARD}/activity`), ctx),
      h.activityCsv(req(`/api/cards/${CARD}/activity.csv`), ctx),
      h.merchants(req(`/api/cards/${CARD}/merchants`), ctx),
      h.label(req(`/api/cards/${CARD}/merchants/${OWNER}/label`, post), ctx),
      h.track(req(`/api/cards/${CARD}/track`, post), ctx),
      h.tick(req("/api/indexer/tick", { headers: { authorization: "Bearer cron" } })),
      denialsHandler(() => {})(req(`/api/cards/${CARD}/denials`, post), ctx),
      alertSettingsHandlers().get(req(`/api/cards/${CARD}/alerts`), ctx),
    ]);
    return Promise.all(responses.map(async (r) => [r.status, await r.json()]));
  }

  it.each([
    ["the kill switch is set", { MOORING_INDEXER_DISABLED: "1" }],
    ["a locked pubnet build fell back to testnet", { NEXT_PUBLIC_STELLAR_NETWORK: "stellar:pubnet", NEXT_PUBLIC_ALLOW_PUBNET: "" }],
    ["an unknown network fell back to testnet", { NEXT_PUBLIC_STELLAR_NETWORK: "mainnet" }],
  ])("is off when %s: 503 on every route and no query", async (_name, env) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    for (const answer of await answers()) expect(answer).toEqual([503, { error: "no_database" }]);
    expect(query).not.toHaveBeenCalled();
  });

  it("is on for a testnet build with a database", async () => {
    const { indexerHandlers } = await import("../../lib/indexer/defaults");
    const res = await indexerHandlers().merchants(new Request(`http://app.local/api/cards/${CARD}/merchants`), {
      params: Promise.resolve({ card: CARD }),
    });
    // The database was asked and does not know the card.
    expect(res.status).toBe(404);
    expect(query).toHaveBeenCalled();
  });
});
