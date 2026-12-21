import { afterEach, describe, expect, it, vi } from "vitest";
import { withTimeout } from "../src/deps.js";

describe("withTimeout", () => {
  afterEach(() => vi.useRealTimers());

  it("passes a result through", async () => {
    await expect(withTimeout(Promise.resolve(1), 10_000, "RPC read")).resolves.toBe(1);
  });

  it("rejects a read that hangs", async () => {
    vi.useFakeTimers();
    const pending = expect(withTimeout(new Promise(() => {}), 10_000, "RPC read")).rejects.toThrow(
      "RPC read timed out after 10 s",
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
  });
});
