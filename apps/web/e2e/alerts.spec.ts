/**
 * Owner alerts on the card screen and the refused rows in the activity feed.
 * `/api/auth/*` and the alert routes are stubbed (the mock wallet returns the
 * challenge unsigned); the chain is the usual mock.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";

import { connectWallet, expect, test } from "./fixtures/app";
import { CARD_ONE, CARD_TWO, OWNER } from "./fixtures/cards";
import { activityBody, stubIndexerOn } from "./fixtures/indexer";

const SECRET = "e2e-placeholder-webhook-secret";

interface Stubbed {
  /** PUT bodies, in order. */
  saved: Record<string, unknown>[];
}

async function stubAlerts(page: Page, opts: { signedIn?: boolean } = {}): Promise<Stubbed> {
  const stubbed: Stubbed = { saved: [] };
  let owner: string | null = opts.signedIn ? OWNER : null;
  let settings = {
    card: CARD_ONE.address,
    email: null as string | null,
    emailVerified: false,
    webhookUrl: null as string | null,
    thresholdUsdc: null as string | null,
    lowBalanceUsdc: null as string | null,
    onDenial: true,
    onBudget80: true,
  };
  const log: unknown[] = [];

  await page.route("**/api/auth/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = { owner };
    if (path.endsWith("/challenge")) body = { xdr: "AAAA-e2e-challenge" };
    if (path.endsWith("/verify")) body = { owner: (owner = OWNER) };
    if (path.endsWith("/logout")) body = { owner: (owner = null) };
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.route("**/api/cards/*/alerts**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (path.endsWith("/log")) return json({ entries: log });
    if (request.method() === "PUT") {
      const input = request.postDataJSON() as Record<string, unknown>;
      stubbed.saved.push(input);
      settings = { ...settings, ...input };
      log.unshift({
        id: log.length + 1,
        kind: "test",
        channel: "webhook",
        status: "sent",
        detail: null,
        createdAt: new Date(Date.now() - 120_000).toISOString(),
      });
      return json({ ...settings, confirmationSent: false, webhookSecret: SECRET });
    }
    return json(settings);
  });
  return stubbed;
}

/** The feed with one reported refusal on top, as the signed-in owner gets it. */
async function stubRefusal(page: Page) {
  await page.route("**/api/cards/*/activity?**", (route) => {
    const body = activityBody(CARD_ONE.address);
    const refused = {
      id: "denial:1",
      kind: "denied",
      ledger: null,
      txHash: null,
      ts: new Date(Date.now() - 60_000).toISOString(),
      amount: "2500000",
      counterparty: "GBSVTVRQ4AEFRNGH2MIOOWZSAVLZKOKNKI4UAGSMBZSNRP4I3FL3ELYP",
      merchantName: null,
      payload: { reason: "over_budget", url: "https://api.example.com/paid" },
    };
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...body, items: [refused, ...body.items] }),
    });
  });
}

test.describe("alerts", () => {
  test("sign in, save, read the webhook secret once and see the delivery log", async ({ page }) => {
    await stubIndexerOn(page, OWNER, [CARD_ONE.address]);
    const stubbed = await stubAlerts(page);
    await connectWallet(page);

    const panel = page.getByTestId("alerts-section");
    await panel.getByRole("button", { name: "Sign in to manage alerts" }).click();
    await panel.getByLabel("Webhook URL").fill("https://hooks.example.com/mooring");
    await panel.getByLabel("Payment above (USDC)").fill("5");
    await panel.getByRole("button", { name: "Save" }).click();

    await expect(panel.getByText("Shown once. Store it now.")).toBeVisible();
    await expect(panel.getByText(SECRET)).toBeVisible();
    await expect(panel.getByRole("list", { name: "Recent deliveries" })).toContainText("sent · webhook · 2 min ago");
    expect(stubbed.saved).toEqual([
      {
        email: null,
        webhookUrl: "https://hooks.example.com/mooring",
        thresholdUsdc: "5",
        lowBalanceUsdc: null,
        onDenial: true,
        onBudget80: true,
      },
    ]);

    const results = await new AxeBuilder({ page }).include('[data-testid="alerts-section"]').analyze();
    expect(results.violations).toEqual([]);
    await panel.screenshot({ path: test.info().outputPath("alerts-panel.png") });

    await panel.getByRole("button", { name: "Sign out" }).click();
    await expect(panel.getByRole("button", { name: "Sign in to manage alerts" })).toBeVisible();
  });

  test("the activity feed shows a refused payment and offers the CSV export", async ({ page }) => {
    await stubIndexerOn(page, OWNER, [CARD_ONE.address]);
    await stubRefusal(page);
    await connectWallet(page);

    const feed = page.getByTestId("activity-section");
    const first = feed.getByRole("list", { name: "Activity items" }).getByRole("listitem").first();
    await expect(first.getByText("Refused", { exact: true })).toBeVisible();
    await expect(first).toContainText("The card's budget for this period is used up — api.example.com");
    await expect(first).toContainText("0.25 USDC");
    await expect(feed.getByRole("link", { name: "Export CSV" })).toHaveAttribute(
      "href",
      `/api/cards/${CARD_ONE.address}/activity.csv`,
    );

    const results = await new AxeBuilder({ page }).include('[data-testid="activity-section"]').analyze();
    expect(results.violations).toEqual([]);
    await feed.screenshot({ path: test.info().outputPath("activity-refused.png") });
  });

  test("an alert link selects its card and reports the confirmed address", async ({ page }) => {
    await stubIndexerOn(page, OWNER, [CARD_ONE.address, CARD_TWO.address]);
    await page.goto(`/cards?card=${CARD_TWO.address}&alerts=confirmed`);
    await page.getByRole("button", { name: "Connect Freighter" }).click();

    await expect(page.getByText("E-mail address confirmed for alerts")).toBeVisible();
    await expect(page.getByRole("button", { name: `Copy card address ${CARD_TWO.address}` })).toBeVisible();
    await page.waitForURL(/\/cards$/);
    // Without an auth secret the server answers 503 and the panel stays away.
    await expect(page.getByTestId("activity-section")).toBeVisible();
    await expect(page.getByTestId("alerts-section")).toHaveCount(0);
  });
});
