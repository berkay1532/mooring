import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AlertsDeepLink } from "@/components/cards/AlertsDeepLink";
import { AlertsSection } from "@/components/cards/AlertsSection";
import { keys } from "@/lib/query/keys";

const wallet = vi.hoisted(() => ({
  address: "GCJJNZTF44SEINHOM4TFNGQDQ5ET4TGQOZL6Y2EZ2YNTKBASZESMKKBD",
  sign: vi.fn(async (xdr: string) => `signed:${xdr}`),
}));
vi.mock("@/lib/wallet/context", () => ({
  useWallet: () => ({ address: wallet.address, adapter: { signTransaction: wallet.sign } }),
}));

const nav = vi.hoisted(() => ({ query: "", replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(nav.query),
  useRouter: () => ({ replace: nav.replace }),
}));

const OWNER = wallet.address;
const OTHER = "GBSVTVRQ4AEFRNGH2MIOOWZSAVLZKOKNKI4UAGSMBZSNRP4I3FL3ELYP";
const CARD = "CBI3L3KLF63F2I72ZGHVC766JZCDPBCTLQVLP7X36G5MB3DVD62CV7RY";

const EMPTY = {
  card: CARD,
  email: null as string | null,
  emailVerified: false,
  webhookUrl: null as string | null,
  thresholdUsdc: null as string | null,
  lowBalanceUsdc: null as string | null,
  onDenial: true,
  onBudget80: true,
};

type Reply = { status?: number; body: unknown };
interface Server {
  session: Reply;
  settings: Reply;
  put: (body: Record<string, unknown>) => Reply;
  test: Reply;
  log: Reply;
  /** Status of `POST /api/auth/logout`. */
  logoutStatus: number;
  calls: { method: string; path: string; body: unknown; headers: Record<string, string> }[];
}
let server: Server;

beforeEach(() => {
  server = {
    session: { body: { owner: OWNER } },
    settings: { body: EMPTY },
    put: (body) => ({ body: { ...EMPTY, ...body, confirmationSent: false } }),
    test: { body: { results: [{ channel: "webhook", status: "sent", detail: null }] } },
    log: { body: { entries: [] } },
    logoutStatus: 200,
    calls: [],
  };
  nav.query = "";
  nav.replace.mockClear();
  wallet.sign.mockClear();
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const path = String(input);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    server.calls.push({ method, path, body, headers: (init.headers ?? {}) as Record<string, string> });
    let reply: Reply;
    if (path === "/api/auth/session") reply = server.session;
    else if (path === "/api/auth/challenge") reply = { body: { xdr: "CHALLENGE" } };
    else if (path === "/api/auth/verify") {
      server.session = { body: { owner: OWNER } };
      reply = { body: { owner: OWNER } };
    } else if (path === "/api/auth/logout" && server.logoutStatus !== 200) {
      reply = { status: server.logoutStatus, body: { error: "request_failed" } };
    } else if (path === "/api/auth/logout") {
      server.session = { body: { owner: null } };
      reply = { body: { owner: null } };
    } else if (path.endsWith("/alerts/test")) reply = server.test;
    else if (path.includes("/alerts/log")) reply = server.log;
    else reply = method === "PUT" ? server.put(body) : server.settings;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const at = (address: string) => (
    <QueryClientProvider client={client}>
      <AlertsSection address={address} />
    </QueryClientProvider>
  );
  const view = render(at(CARD));
  return { client, invalidate, ...view, selectCard: (address: string) => view.rerender(at(address)) };
}

/** What a screen reader is told: the text of every polite live region. */
const announced = () =>
  [...document.querySelectorAll('[aria-live="polite"]')].map((el) => el.textContent).filter(Boolean);

const puts = () => server.calls.filter((c) => c.method === "PUT");
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

describe("AlertsSection", () => {
  it("is hidden when the session endpoint answers 503", async () => {
    server.session = { status: 503, body: { error: "alerts_disabled" } };
    const { container } = mount();
    await waitFor(() => expect(server.calls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(container).toBeEmptyDOMElement();
  });

  it("asks to sign in, signs the challenge with the wallet, then shows the saved values", async () => {
    server.session = { body: { owner: null } };
    server.settings = { body: { ...EMPTY, email: "ops@example.com", emailVerified: true, thresholdUsdc: "5", onBudget80: false } };
    const { invalidate } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to manage alerts" }));

    expect(await screen.findByLabelText("E-mail")).toHaveValue("ops@example.com");
    expect(screen.getByLabelText("Payment above (USDC)")).toHaveValue("5");
    expect(screen.getByLabelText("Refused payments")).toBeChecked();
    expect(screen.getByLabelText("80 % of period budget")).not.toBeChecked();
    expect(screen.queryByText("Pending confirmation")).not.toBeInTheDocument();
    expect(wallet.sign).toHaveBeenCalledWith("CHALLENGE", expect.objectContaining({ address: OWNER }));
    expect(server.calls.find((c) => c.path === "/api/auth/verify")?.body).toEqual({ xdr: "signed:CHALLENGE" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.activity(CARD) });
  });

  it("asks to sign in again when the session belongs to another wallet", async () => {
    server.session = { body: { owner: OTHER } };
    mount();
    expect(await screen.findByText("Signed in as another wallet — sign in again")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in to manage alerts" })).toBeInTheDocument();
    expect(screen.queryByLabelText("E-mail")).not.toBeInTheDocument();
    expect(server.calls.some((c) => c.path.includes("/alerts"))).toBe(false);
  });

  it("saves the trimmed body as JSON and shows the webhook secret once, with a copy button", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    server.put = (body) => ({ body: { ...EMPTY, ...body, confirmationSent: false, webhookSecret: "test-placeholder-secret" } });
    mount();
    fireEvent.change(await screen.findByLabelText("Webhook URL"), { target: { value: " https://hooks.example.com/mooring " } });
    fireEvent.change(screen.getByLabelText("Balance below (USDC)"), { target: { value: "2.5" } });
    fireEvent.click(screen.getByLabelText("Refused payments"));
    save();

    expect(await screen.findByText("Shown once. Store it now.")).toBeInTheDocument();
    expect(puts()[0]!.path).toBe(`/api/cards/${CARD}/alerts`);
    expect(puts()[0]!.headers["content-type"]).toBe("application/json");
    expect(puts()[0]!.body).toEqual({
      email: null,
      webhookUrl: "https://hooks.example.com/mooring",
      thresholdUsdc: null,
      lowBalanceUsdc: "2.5",
      onDenial: false,
      onBudget80: true,
    });
    expect(screen.getByText("test-placeholder-secret")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("test-placeholder-secret"));
  });

  it("shows Pending confirmation and Resend sends the saved values, not the unsaved edits", async () => {
    server.settings = { body: { ...EMPTY, email: "ops@example.com" } };
    mount();
    expect(await screen.findByText("Pending confirmation")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "half-typed" } });
    fireEvent.click(screen.getByRole("button", { name: "Resend" }));
    expect(await screen.findByText("Confirmation mail could not be sent — try Resend or contact the operator")).toBeInTheDocument();
    expect(puts()[0]!.body).toMatchObject({ email: "ops@example.com", resendConfirmation: true });
    expect(screen.getByLabelText("E-mail")).toHaveValue("half-typed");
  });

  it("warns about a failed confirmation mail only when one was due", async () => {
    mount();
    fireEvent.change(await screen.findByLabelText("E-mail"), { target: { value: "new@example.com" } });
    save();
    expect(await screen.findByText(/Confirmation mail could not be sent/)).toBeInTheDocument();
    save();
    expect(await screen.findByText("Saved")).toBeInTheDocument();
    expect(screen.queryByText(/Confirmation mail could not be sent/)).not.toBeInTheDocument();
  });

  it.each([
    ["invalid_email", "E-mail", "Enter a valid e-mail address."],
    ["invalid_webhook", "Webhook URL", "Enter an https:// webhook URL without a user name or password."],
    ["private_webhook", "Webhook URL", "Webhook host is private or unreachable"],
    ["invalid_amount", "Payment above (USDC)", "Enter amounts as positive numbers with up to 7 decimals."],
  ])("maps %s to the field's description", async (code, label, copy) => {
    server.put = () => ({ status: 400, body: { error: code } });
    mount();
    await screen.findByLabelText(label);
    save();
    await waitFor(() => expect(announced()).toEqual([copy]));
    const input = screen.getByLabelText(label);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(document.getElementById(input.getAttribute("aria-describedby")!.split(" ")[0]!)).toHaveTextContent(copy);
  });

  it("uses a generic line for any other error", async () => {
    server.put = () => ({ status: 415, body: { error: "unsupported_media_type" } });
    mount();
    await screen.findByLabelText("E-mail");
    save();
    expect(await screen.findByText("Something went wrong. Try again.")).toBeInTheDocument();
  });

  it("sends a test with a JSON content type and reports the daily limit", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Send test" }));
    expect(await screen.findByText("Test: webhook sent")).toBeInTheDocument();
    const call = server.calls.find((c) => c.path.endsWith("/alerts/test"))!;
    expect(call.method).toBe("POST");
    expect(call.headers["content-type"]).toBe("application/json");
    server.test = { status: 429, body: { error: "rate_limited" } };
    fireEvent.click(screen.getByRole("button", { name: "Send test" }));
    expect(await screen.findByText("Daily test limit reached")).toBeInTheDocument();
  });

  it("renders the last five log rows with relative time", async () => {
    const entry = (id: number) => ({
      id,
      kind: "test",
      channel: id === 1 ? "email" : "webhook",
      status: "sent",
      detail: null,
      createdAt: new Date(Date.now() - 120_000).toISOString(),
    });
    server.log = { body: { entries: [1, 2, 3, 4, 5, 6].map(entry) } };
    mount();
    const list = await screen.findByRole("list", { name: "Recent deliveries" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(5);
    expect(within(list).getByText("sent · e-mail · 2 min ago")).toBeInTheDocument();
  });

  it("signs out back to the sign-in button", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("button", { name: "Sign in to manage alerts" })).toBeInTheDocument();
  });

  it("reports a failed sign-out in the status line and stays signed in", async () => {
    server.logoutStatus = 500;
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(announced()).toEqual(["Could not sign out. Try again."]));
    expect(screen.getByLabelText("E-mail")).toBeInTheDocument();
  });

  it("forgets a failed sign-in when another card is selected", async () => {
    server.session = { body: { owner: null } };
    wallet.sign.mockRejectedValueOnce(new Error("rejected"));
    const { selectCard } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to manage alerts" }));
    await waitFor(() => expect(announced()).toEqual([expect.stringContaining("Sign-in failed")]));
    selectCard("CAXB2N4XYXXIUJNOCJVRAHVZJD262GSBIEJRHVW6BD3GY5LGPVDVD2D5");
    expect(screen.getByRole("button", { name: "Sign in to manage alerts" })).toBeInTheDocument();
    expect(announced()).toEqual([]);
  });

  it("says so when the session is not the card's owner", async () => {
    server.settings = { status: 403, body: { error: "forbidden" } };
    mount();
    expect(await screen.findByText("Only the card's owner can manage its alerts.")).toBeInTheDocument();
    expect(screen.queryByLabelText("E-mail")).not.toBeInTheDocument();
  });
});

describe("AlertsDeepLink", () => {
  const run = (query: string) => {
    nav.query = query;
    const onCard = vi.fn();
    const onConfirmed = vi.fn();
    const ui = <AlertsDeepLink onCard={onCard} onConfirmed={onConfirmed} />;
    const { rerender } = render(ui);
    rerender(<AlertsDeepLink onCard={onCard} onConfirmed={onConfirmed} />);
    return { onCard, onConfirmed };
  };

  it("hands over ?card= once and strips the query", () => {
    const { onCard, onConfirmed } = run(`card=${CARD}`);
    expect(onCard).toHaveBeenCalledTimes(1);
    expect(onCard).toHaveBeenCalledWith(CARD);
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(nav.replace).toHaveBeenCalledWith("/cards");
  });

  it("reports ?alerts=confirmed", () => {
    const { onCard, onConfirmed } = run("alerts=confirmed");
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(onCard).not.toHaveBeenCalled();
  });

  it("does nothing on a plain URL", () => {
    run("fund=1");
    expect(nav.replace).not.toHaveBeenCalled();
  });
});
