import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PUBNET_TEXT =
  "Pubnet build — Mooring's factory is not deployed on mainnet yet; cards cannot be created here";

async function renderBanner() {
  const { NetworkBanner } = await import("../../components/layout/NetworkBanner");
  return render(<NetworkBanner />);
}

describe("NetworkBanner", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
  });

  it("renders nothing on testnet", async () => {
    const { container } = await renderBanner();
    expect(container).toBeEmptyDOMElement();
  });

  it("says that the factory is not deployed on a pubnet build", async () => {
    vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "stellar:pubnet");
    vi.stubEnv("NEXT_PUBLIC_ALLOW_PUBNET", "1");
    vi.stubEnv("NEXT_PUBLIC_FACTORY_ADDRESS", "");
    await renderBanner();
    expect(screen.getByRole("status")).toHaveTextContent(PUBNET_TEXT);
  });

  it("is a plain status line on a pubnet build with a factory", async () => {
    vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "stellar:pubnet");
    vi.stubEnv("NEXT_PUBLIC_ALLOW_PUBNET", "1");
    await renderBanner();
    expect(screen.getByRole("status").textContent).toBe("Pubnet build");
  });

  it("shows the configuration warning when pubnet is locked", async () => {
    vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "stellar:pubnet");
    await renderBanner();
    const { config } = await import("../../lib/config");
    expect(config.networkWarning).toBeTruthy();
    expect(screen.getByRole("status")).toHaveTextContent(config.networkWarning as string);
    expect(screen.queryByText(PUBNET_TEXT)).not.toBeInTheDocument();
  });
});
