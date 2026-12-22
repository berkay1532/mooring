import { StrKey } from "@stellar/stellar-sdk";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import NewCardPage from "../../app/cards/new/page";
import { TxToastProvider } from "../../components/ui/TxToast";
import { CardDetails } from "../../components/cards/CardDetails";
import { FundDeepLink } from "../../components/cards/FundDeepLink";
import type { CardInfo } from "../../lib/chain/card";
import { deriveCardAddress, saltBytes } from "../../lib/chain/derive";
import { config } from "../../lib/config";
import { getMerchantLabels, getSelected } from "../../lib/prefs";

const OWNER = "GCJJNZTF44SEINHOM4TFNGQDQ5ET4TGQOZL6Y2EZ2YNTKBASZESMKKBD";
const AGENT = "GDHDJL3RT6S3OABSHLOEOCBH4BMMAKLVOR5FPEHXG5ZW2DDJDRRJJSM7";
const MERCHANT = "GAIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCF6M";
const MERCHANT_2 = "CAZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTGMZTGGJH";
const CARD = "CBXHE6IOGUVDJEKAHPJGFXRPYSI7H6UFWQE2AYTE5HOSEOWFEXWJ6ULP";
const RAIL_PAY = "GBSVTVRQ4AEFRNGH2MIOOWZSAVLZKOKNKI4UAGSMBZSNRP4I3FL3ELYP";
const RAIL_URL = "https://demo.rail402.dev/weather";
const BASE = 10_000_000n;
const NOW = 1_800_000_000;

// --- mocks ----------------------------------------------------------------

const push = vi.fn();
const replace = vi.fn();
let searchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace, back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/cards/new",
  useSearchParams: () => searchParams,
}));

vi.mock("@/lib/wallet/context", () => ({
  useWallet: () => ({
    status: "connected",
    ready: true,
    address: OWNER,
    networkPassphrase: config.networkPassphrase,
    wallet: { publicKey: OWNER, signTransaction: vi.fn() },
    connect: vi.fn(),
    disconnect: vi.fn(),
    adapter: {},
  }),
}));

vi.mock("@/lib/merchants/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/merchants/client")>()),
  resolveMerchantUrl: async (url: string) => ({
    ok: true,
    url,
    payTo: RAIL_PAY,
    network: "stellar:testnet",
    asset: "USDC",
    amount: "10000",
    scheme: "exact",
    service: { name: "Rail402 demo" },
  }),
}));

const discoverCardsMock = vi.fn(async () => [] as string[]);
vi.mock("@/lib/chain/discover", () => ({
  discoverCards: (...args: unknown[]) => discoverCardsMock(...(args as [])),
}));

const runCalls: Array<{ args: unknown }> = [];
/** Every `create_card` parameter object the wizard actually built. */
const createParams: Array<Record<string, never>> = [];
const addMerchantCalls: Array<[string, string]> = [];
let confirmImmediately = false;
/** When set, `run()` lands in `failed` with this translated error. */
let failWith: { title: string; detail?: string; next?: string } | null = null;
/**
 * Whether that failure happened *before* submission (a declined signature, a
 * failed simulation): the real hook only has a hash once `sendTransaction`
 * answered, and the wizard reads exactly that to decide the step lock.
 */
let failBeforeSubmit = false;
/** Runs while an `add_merchant` transaction is being built (lets a test fail only that run). */
let onAddMerchantBuild: (() => void) | null = null;
/** What the factory's simulated `create_card` returns, if anything. */
let factoryResult: string | undefined;

const FAKE_WALLET = { publicKey: OWNER, signTransaction: vi.fn() };

vi.mock("@/lib/chain/card", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/chain/card")>();
  return {
    ...actual,
    buildCreateCard: async (params: Record<string, never>) => {
      createParams.push(params);
      return { result: factoryResult };
    },
    buildAddMerchant: async (address: string, merchant: string) => {
      addMerchantCalls.push([address, merchant]);
      onAddMerchantBuild?.();
      return { result: undefined };
    },
  };
});

/**
 * A `useContractAction` stand-in with real per-instance state (see
 * details.test.tsx). Unlike that one it actually calls `build(args, wallet)`
 * — so the arguments the wizard hands the factory are covered — and it
 * invalidates the caller's query keys on confirmation, which is what makes
 * the salt refetch (and so the B1 regression) reproducible here.
 */
function fakeUseContractAction(
  build: (args: never, wallet: never) => Promise<unknown>,
  opts: { onConfirmed?: (hash: string) => void; invalidates: (args: never) => unknown[] },
) {
  const [state, setState] = useState<string>("idle");
  const [error, setError] = useState<typeof failWith>(null);
  const queryClient = useQueryClient();
  return {
    state,
    hash: state === "idle" || (state === "failed" && failBeforeSubmit) ? null : "HASH",
    error,
    reset: () => setState("idle"),
    run: async (args: never) => {
      runCalls.push({ args });
      setState("preparing");
      await build(args, FAKE_WALLET as never);
      if (failWith) {
        setError(failWith);
        setState("failed");
        return;
      }
      if (confirmImmediately) {
        setState("confirmed");
        opts.onConfirmed?.("HASH");
        for (const key of opts.invalidates(args)) {
          void queryClient.invalidateQueries({ queryKey: key as never });
        }
      }
    },
  };
}

let cardInfo: CardInfo;

vi.mock("@/lib/query/hooks", async (importOriginal) => ({
  // The real constants (NOT_CONFIRMED_TITLE) alongside the faked hooks.
  ...(await importOriginal<typeof import("../../lib/query/hooks")>()),
  useContractAction: (build: never, opts: never) => fakeUseContractAction(build, opts),
  useCardInfo: () => ({ data: cardInfo, isLoading: false, error: null }),
  useMerchants: () => ({ data: [MERCHANT], isLoading: false, error: null }),
  useUsdcBalance: () => ({ data: 1_842_000_000n, isLoading: false, error: null }),
}));

function info(): CardInfo {
  return {
    owner: OWNER,
    signer: new Uint8Array(32).fill(7),
    token: config.usdc,
    label: "inference-agent",
    policy: {
      period_amount: 50n * BASE,
      period_duration: 86_400n,
      max_per_tx: 10n * BASE,
      expiry: BigInt(NOW + 2_505_600),
    },
    state: 0,
    period: { start: BigInt(NOW - 3_600), spent: 10n * BASE },
    remaining: 40n * BASE,
    balance: 110_000_001n,
    allow_count: 1,
  };
}

// --- harness ---------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <TxToastProvider>{children}</TxToastProvider>
    </QueryClientProvider>
  );
}

function wizard() {
  return render(<NewCardPage />, { wrapper: Wrapper });
}

const type = (label: RegExp | string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

const click = (name: RegExp | string) => fireEvent.click(screen.getByRole("button", { name }));

/** Fills a valid step 1 and advances to step 2. */
function fillPolicy(over: { label?: string; budget?: string; perTx?: string } = {}) {
  type(/card name/i, over.label ?? "inference-agent");
  type(/period budget/i, over.budget ?? "50");
  type(/max per transaction/i, over.perTx ?? "10");
  click(/continue/i);
}

/** Adds a bare address through the "Add by address instead" disclosure. */
async function addByAddress(address: string) {
  if (!screen.queryByLabelText(/merchant address/i)) click(/add by address instead/i);
  type(/merchant address/i, address);
  click(/^add$/i);
  // An address already on the list leaves Add disabled, so no modal opens.
  const dialog = screen.queryByRole("dialog");
  if (!dialog) return;
  fireEvent.click(within(dialog).getByRole("checkbox"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Add to list" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

/** Looks a service URL up on step 2 and approves it. */
async function addByUrl(url = RAIL_URL) {
  type(/service url/i, url);
  click(/look up/i);
  await screen.findByRole("group", { name: /service rail402 demo/i });
  click(/add to list/i);
  // The explicit confirmation modal: tick the responsibility box, then add.
  const dialog = await screen.findByRole("dialog", { name: /to the list\?/i });
  fireEvent.click(within(dialog).getByRole("checkbox"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Add to list" }));
}

/** Fills a valid step 2 and advances to step 3. */
function fillAgent() {
  type(/agent public key/i, AGENT);
  click(/continue/i);
}

beforeEach(() => {
  push.mockClear();
  replace.mockClear();
  runCalls.length = 0;
  createParams.length = 0;
  addMerchantCalls.length = 0;
  confirmImmediately = false;
  failWith = null;
  failBeforeSubmit = false;
  onAddMerchantBuild = null;
  factoryResult = undefined;
  discoverCardsMock.mockClear();
  discoverCardsMock.mockResolvedValue([]);
  searchParams = new URLSearchParams();
  cardInfo = info();
  localStorage.clear();
});

afterEach(cleanup);

// --- step 1: policy --------------------------------------------------------

describe("new-card wizard · step 1 (policy)", () => {
  it("shows the three steps with only the current one reachable", () => {
    wizard();
    expect(screen.getByRole("button", { name: /1 · policy/i })).toHaveAttribute("aria-current", "step");
    expect(screen.getByRole("button", { name: /agent & merchants/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /confirm/i })).toBeDisabled();
  });

  it("updates the preview card live as the label and budget are typed", () => {
    wizard();
    type(/card name/i, "inference-agent");
    type(/period budget/i, "50");
    expect(screen.getByTestId("footer-label")).toHaveTextContent("inference-agent");
    expect(screen.getByTestId("budget-remaining")).toHaveTextContent("50.00 / 50.00");
    expect(screen.getByTestId("status")).toHaveTextContent(/draft/i);
  });

  it("counts label bytes, not characters, and names the byte count when too long", () => {
    wizard();
    type(/card name/i, "inference-agent"); // 15 ASCII bytes
    expect(screen.getByText(/15 \/ 32 bytes/)).toBeInTheDocument();

    type(/card name/i, "çç"); // 2 characters, 4 bytes
    expect(screen.getByText(/4 \/ 32 bytes/)).toBeInTheDocument();

    type(/card name/i, "ç".repeat(17)); // 17 characters, 34 bytes
    expect(screen.getByText(/34 bytes/)).toBeInTheDocument();
  });

  it("refuses to advance with an empty label and says so", () => {
    wizard();
    type(/period budget/i, "50");
    type(/max per transaction/i, "10");
    click(/continue/i);
    expect(screen.getByText(/give the card a name/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/card name/i)).toBeInTheDocument(); // still on step 1
  });

  it("rejects a per-transaction cap larger than the period budget", () => {
    wizard();
    type(/card name/i, "inference-agent");
    type(/period budget/i, "50");
    type(/max per transaction/i, "60");
    expect(screen.getByText(/larger than the period budget/i)).toBeInTheDocument();
    click(/continue/i);
    expect(screen.getByLabelText(/max per transaction/i)).toBeInTheDocument(); // still on step 1
  });

  it("counts the trimmed label, which is what gets submitted", () => {
    wizard();
    type(/card name/i, "agent   ");
    expect(screen.getByText(/5 \/ 32 bytes/)).toBeInTheDocument();
  });

  it("refuses an absurd budget rather than failing at signing time", () => {
    wizard();
    type(/card name/i, "inference-agent");
    type(/period budget/i, "9999999999999");
    expect(screen.getByText(/larger than this app supports/i)).toBeInTheDocument();
  });

  it("asks for a custom period of at least 60 seconds", () => {
    wizard();
    fireEvent.click(screen.getByRole("radio", { name: /custom/i }));
    type(/period length/i, "30");
    expect(screen.getByText(/at least 60 seconds/i)).toBeInTheDocument();
  });
});

// --- step 2: agent & merchants --------------------------------------------

describe("new-card wizard · step 2 (agent & merchants)", () => {
  it("advances from a valid policy and points at the CLI for a key", () => {
    wizard();
    fillPolicy();
    expect(screen.getByLabelText(/agent public key/i)).toBeInTheDocument();
    expect(screen.getByText(/mooring keygen/)).toBeInTheDocument();
  });

  it("rejects a key that is not a G… ed25519 public key and ticks a valid one", () => {
    wizard();
    fillPolicy();
    type(/agent public key/i, "not-a-key");
    expect(screen.getByText(/not a Stellar public key/i)).toBeInTheDocument();
    click(/continue/i);
    expect(screen.getByLabelText(/agent public key/i)).toBeInTheDocument(); // still on step 2

    type(/agent public key/i, AGENT);
    expect(screen.getByText(/valid key/i)).toBeInTheDocument();
  });

  it("deduplicates merchants and removes them from the chip list", async () => {
    wizard();
    fillPolicy();
    await addByAddress(MERCHANT);
    await addByAddress(MERCHANT);

    const list = screen.getByRole("list", { name: /merchants/i });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    // The resolver's own Add button refuses an address that is already listed.
    expect(screen.getByRole("button", { name: /^add$/i })).toBeDisabled();

    fireEvent.click(within(list).getByRole("button", { name: /remove merchant/i }));
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
  });

  it("adds a service by URL and shows its name above the short address", async () => {
    wizard();
    fillPolicy();
    await addByUrl();
    const list = screen.getByRole("list", { name: /merchants/i });
    const item = within(list).getByRole("listitem");
    expect(item).toHaveTextContent("Rail402 demo");
    expect(item).toHaveTextContent("GBSV…ELYP");
    expect(item).not.toHaveTextContent(RAIL_PAY);

    type(/service url/i, RAIL_URL);
    click(/look up/i);
    expect(await screen.findByRole("button", { name: /already allowed/i })).toBeDisabled();
  });

  it("forgets a service's name when it is removed", async () => {
    wizard();
    fillPolicy();
    await addByUrl();
    fireEvent.click(screen.getByRole("button", { name: /remove merchant/i }));
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
    // The same payTo again, now as a bare address: no stale name comes back.
    await addByAddress(RAIL_PAY);
    const item = within(screen.getByRole("list", { name: /merchants/i })).getByRole("listitem");
    expect(item).toHaveTextContent(RAIL_PAY);
    expect(item).not.toHaveTextContent("Rail402 demo");
  });

  it("still adds a bare address through the disclosure, shown in full", async () => {
    wizard();
    fillPolicy();
    await addByAddress(MERCHANT);
    expect(within(screen.getByRole("list", { name: /merchants/i })).getByText(MERCHANT)).toBeInTheDocument();
  });

  it("warns that an empty allowlist cannot pay anyone", () => {
    wizard();
    fillPolicy();
    expect(screen.getByText(/cannot pay anyone/i)).toBeInTheDocument();
  });

  it("disables a forward chip once an earlier step stops being valid", () => {
    wizard();
    fillPolicy();
    fillAgent();
    click(/✓ policy/i);
    type(/period budget/i, "");
    expect(screen.getByRole("button", { name: /confirm/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /agent & merchants/i })).toBeDisabled();
  });

  it("keeps step 1 state when going back", () => {
    wizard();
    fillPolicy({ label: "research-agent" });
    click(/back/i);
    expect(screen.getByLabelText(/card name/i)).toHaveValue("research-agent");
    expect(screen.getByLabelText(/period budget/i)).toHaveValue("50");
  });
});

// --- step 3: confirm -------------------------------------------------------

describe("new-card wizard · step 3 (confirm)", () => {
  const expected = () => deriveCardAddress(OWNER, saltBytes(0), config.factory, config.networkPassphrase);

  it("summarises the policy in plain language and shows the expected address", async () => {
    wizard();
    fillPolicy();
    fillAgent();

    expect(screen.getByText(/up to 50\.00 USDC per day/i)).toBeInTheDocument();
    expect(screen.getByText(/at most 10\.00 USDC per request/i)).toBeInTheDocument();
    expect(screen.getByText(/freeze, change or cancel/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(expected())).toBeInTheDocument());
  });

  it("disables creation with a note when the build has no factory", async () => {
    // `lib/config.ts` reads the environment at import, so the page (and the
    // toast context it shares with the wrapper) is loaded afresh.
    vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "stellar:pubnet");
    vi.stubEnv("NEXT_PUBLIC_ALLOW_PUBNET", "1");
    vi.stubEnv("NEXT_PUBLIC_FACTORY_ADDRESS", "");
    vi.resetModules();
    try {
      const { default: Page } = await import("../../app/cards/new/page");
      const { TxToastProvider: Toasts } = await import("../../components/ui/TxToast");
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <Toasts>
            <Page />
          </Toasts>
        </QueryClientProvider>,
      );
      fillPolicy();
      fillAgent();
      expect(screen.getByText(/factory is not deployed on this network yet/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /create with freighter/i })).toBeDisabled();
      expect(screen.queryByText(/working out the address/i)).not.toBeInTheDocument();
      expect(discoverCardsMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("uses the first free salt from discovery", async () => {
    discoverCardsMock.mockResolvedValue([CARD, CARD]);
    wizard();
    fillPolicy();
    fillAgent();
    const address = deriveCardAddress(OWNER, saltBytes(2), config.factory, config.networkPassphrase);
    await waitFor(() => expect(screen.getByText(address)).toBeInTheDocument());
  });

  it("creates the card, selects it and lands on /cards with the fund sheet", async () => {
    confirmImmediately = true;
    wizard();
    fillPolicy();
    fillAgent();
    await waitFor(() => expect(screen.getByText(expected())).toBeInTheDocument());

    click(/create with freighter/i);

    await waitFor(() => expect(push).toHaveBeenCalledWith("/cards?fund=1"));
    expect(runCalls).toHaveLength(1);
    expect(getSelected(OWNER)).toBe(expected());
  });

  it("builds create_card with the owner, agent key, USDC token, policy, label and salt", async () => {
    confirmImmediately = true;
    wizard();
    fillPolicy();
    fillAgent();
    await waitFor(() => expect(screen.getByText(expected())).toBeInTheDocument());

    click(/create with freighter/i);
    await waitFor(() => expect(createParams).toHaveLength(1));

    const params = createParams[0] as unknown as {
      owner: string;
      signer: Uint8Array;
      token: string;
      label: string;
      salt: Uint8Array;
      policy: { period_amount: bigint; max_per_tx: bigint; period_duration: bigint; expiry: bigint };
    };
    expect(params.owner).toBe(OWNER);
    expect(params.token).toBe(config.usdc);
    expect(params.label).toBe("inference-agent");
    expect(StrKey.encodeEd25519PublicKey(Buffer.from(params.signer))).toBe(AGENT);
    expect(Array.from(params.salt)).toEqual(Array.from(saltBytes(0)));
    expect(params.policy.period_amount).toBe(50n * BASE);
    expect(params.policy.max_per_tx).toBe(10n * BASE);
    expect(params.policy.period_duration).toBe(86_400n);
    expect(typeof params.policy.expiry).toBe("bigint");
    expect(Number(params.policy.expiry)).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it("prefers the address the factory returns over the derived one", async () => {
    confirmImmediately = true;
    factoryResult = CARD;
    wizard();
    fillPolicy();
    fillAgent();
    await waitFor(() => expect(screen.getByText(expected())).toBeInTheDocument());

    click(/create with freighter/i);
    await waitFor(() => expect(push).toHaveBeenCalledWith("/cards?fund=1"));
    expect(getSelected(OWNER)).toBe(CARD);
  });

  it("keeps showing the created card's address after the salt query refetches", async () => {
    confirmImmediately = true;
    wizard();
    fillPolicy();
    await addByAddress(MERCHANT);
    fillAgent();
    await waitFor(() => expect(screen.getByText(expected())).toBeInTheDocument());

    // Once the card lands, discovery finds one more card — so a refetched
    // salt would derive the *next* card's address.
    discoverCardsMock.mockResolvedValue([expected()]);
    click(/create with freighter/i);

    await waitFor(() => expect(discoverCardsMock.mock.calls.length).toBeGreaterThan(1));
    const nextAddress = deriveCardAddress(OWNER, saltBytes(1), config.factory, config.networkPassphrase);
    expect(screen.queryByText(nextAddress)).not.toBeInTheDocument();
    expect(screen.getByText(expected())).toBeInTheDocument();
    expect(addMerchantCalls).toEqual([[expected(), MERCHANT]]);
    await waitFor(() => expect(getSelected(OWNER)).toBe(expected()));
  });

  it("sends the owner to their cards after a poll timeout instead of re-creating", async () => {
    failWith = { title: "Not confirmed yet", detail: "Still pending after 60 seconds." };
    wizard();
    fillPolicy();
    fillAgent();
    await waitFor(() => expect(screen.getByText(expected())).toBeInTheDocument());

    click(/create with freighter/i);
    await waitFor(() => expect(screen.getByRole("button", { name: /check my cards/i })).toBeInTheDocument());
    expect(screen.getByText(/may still have been created/i)).toBeInTheDocument();

    click(/check my cards/i);
    expect(push).toHaveBeenCalledWith("/cards");
    expect(runCalls).toHaveLength(1); // never re-ran create_card with the same salt
  });

  it("locks the steps while the card is being created", async () => {
    confirmImmediately = false;
    wizard();
    fillPolicy();
    fillAgent();
    await waitFor(() => expect(screen.getByText(expected())).toBeInTheDocument());

    click(/create with freighter/i);
    await waitFor(() => expect(screen.getByRole("button", { name: /← back/i })).toBeDisabled());
    expect(screen.getByRole("button", { name: /✓ policy/i })).toBeDisabled();
  });

  it("releases the step lock when the create fails before submission, keeping the salt", async () => {
    confirmImmediately = false;
    failWith = { title: "Signing request declined", detail: "You declined the request in Freighter." };
    failBeforeSubmit = true;
    wizard();
    fillPolicy();
    fillAgent();
    await waitFor(() => expect(screen.getByText(expected())).toBeInTheDocument());

    click(/create with freighter/i);
    await waitFor(() => expect(screen.getByText("Signing request declined")).toBeInTheDocument());

    // Nothing was deployed, so the wizard is editable again.
    expect(screen.getByRole("button", { name: /← back/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /✓ policy/i })).toBeEnabled();

    // Back to step 1, change the budget, and retry: the address (and so the
    // salt) is still the one that was on screen before the first attempt.
    click(/← back/i);
    click(/✓ policy/i);
    type(/period budget/i, "60");
    click(/continue/i);
    click(/continue/i);
    expect(screen.getByText(expected())).toBeInTheDocument();

    failWith = null;
    failBeforeSubmit = false;
    click(/create with freighter/i);
    await waitFor(() => expect(runCalls).toHaveLength(2));
    expect((runCalls[1].args as { salt: number; address: string }).salt).toBe(0);
    expect((runCalls[1].args as { salt: number; address: string }).address).toBe(expected());
  });

  it("shows the name and the responsibility notice once on the confirm step", async () => {
    wizard();
    fillPolicy();
    await addByUrl();
    await addByAddress(MERCHANT);
    fillAgent();
    expect(screen.getByText("Rail402 demo")).toBeInTheDocument();
    expect(screen.getAllByText(/does not vouch for the service/i)).toHaveLength(1);
  });

  it("omits the notice when there are no merchants", () => {
    wizard();
    fillPolicy();
    fillAgent();
    expect(screen.queryByText(/does not vouch for the service/i)).not.toBeInTheDocument();
  });

  it("stores the service's label once its add_merchant transaction confirms", async () => {
    confirmImmediately = true;
    wizard();
    fillPolicy();
    await addByUrl();
    await addByAddress(MERCHANT);
    fillAgent();
    await waitFor(() => expect(screen.getByText(expected())).toBeInTheDocument());
    click(/create with freighter/i);
    await waitFor(() => expect(push).toHaveBeenCalledWith("/cards?fund=1"));
    expect(getMerchantLabels(OWNER, expected())).toEqual({
      [RAIL_PAY]: { name: "Rail402 demo", url: RAIL_URL },
    });
  });

  it("stores no label when the add_merchant transaction fails", async () => {
    confirmImmediately = true;
    onAddMerchantBuild = () => {
      failWith = { title: "Transaction failed" };
    };
    wizard();
    fillPolicy();
    await addByUrl();
    fillAgent();
    await waitFor(() => expect(screen.getByText(expected())).toBeInTheDocument());
    click(/create with freighter/i);
    await waitFor(() => expect(addMerchantCalls).toHaveLength(1));
    await screen.findByText(/last transaction did not go through/i);
    expect(getMerchantLabels(OWNER, expected())).toEqual({});
  });

  it("adds each collected merchant in its own transaction after the card exists", async () => {
    confirmImmediately = true;
    wizard();
    fillPolicy();
    await addByAddress(MERCHANT);
    await addByAddress(MERCHANT_2);
    fillAgent();
    await waitFor(() => expect(screen.getByText(expected())).toBeInTheDocument());

    expect(screen.getByText(/2 more/i)).toBeInTheDocument(); // one create + two merchant transactions
    click(/create with freighter/i);

    await waitFor(() => expect(runCalls).toHaveLength(3));
    expect(runCalls[1].args).toMatchObject({ card: expected(), merchant: MERCHANT });
    expect(runCalls[2].args).toMatchObject({ card: expected(), merchant: MERCHANT_2 });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/cards?fund=1"));

    // One toast per transaction, in order, each confirmed.
    const toasts = screen.getAllByTestId("tx-toast");
    expect(toasts).toHaveLength(3);
    expect(toasts[0]).toHaveTextContent("Create card inference-agent");
    expect(toasts[1]).toHaveTextContent(/Add merchant GAIR…CF6M \(1 of 2\)/);
    expect(toasts[2]).toHaveTextContent(/\(2 of 2\)/);
    for (const toast of toasts) expect(toast).toHaveAttribute("data-state", "confirmed");
  });
});

// --- fund deep link --------------------------------------------------------

describe("fund deep link", () => {
  it("fires once for ?fund=1 and strips the parameter", async () => {
    searchParams = new URLSearchParams("fund=1");
    const onFund = vi.fn();
    const { rerender } = render(<FundDeepLink onFund={onFund} />);
    rerender(<FundDeepLink onFund={onFund} />);
    await waitFor(() => expect(onFund).toHaveBeenCalledTimes(1));
    expect(replace).toHaveBeenCalledWith("/cards");
  });

  it("does nothing without the parameter", async () => {
    const onFund = vi.fn();
    render(<FundDeepLink onFund={onFund} />);
    await waitFor(() => expect(replace).not.toHaveBeenCalled());
    expect(onFund).not.toHaveBeenCalled();
  });

  it("opens the fund sheet on the details panel when signalled, and reports it once", async () => {
    const onFundOpened = vi.fn();
    render(
      <CardDetails
        address={CARD}
        owner={OWNER}
        nowUnix={NOW}
        fundSignal={1}
        onFundOpened={onFundOpened}

        onRemoved={() => {}}
      />,
      { wrapper: Wrapper },
    );
    await waitFor(() => expect(screen.getByText(/fund the card/i)).toBeInTheDocument());
    expect(onFundOpened).toHaveBeenCalledTimes(1);
  });

  it("does not open the fund sheet for the next card once the signal is consumed", async () => {
    render(
      <CardDetails address={CARD} owner={OWNER} nowUnix={NOW} fundSignal={0} onRemoved={() => {}} />,
      { wrapper: Wrapper },
    );
    await waitFor(() => expect(screen.getByText(/inference-agent/i)).toBeInTheDocument());
    expect(screen.queryByText(/fund the card/i)).not.toBeInTheDocument();
  });
});
