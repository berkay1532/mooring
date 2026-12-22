import type { QueryKey } from "@tanstack/react-query";

/**
 * A typed factory for every React Query key this app uses. Centralizing
 * these means a write's `invalidates(args)` (see `useContractAction` in
 * `./action.ts`) and a hook's own `queryKey` always agree on shape, and a
 * rename only touches this file.
 */
export const keys = {
  /** An owner's card list (discovered + added). */
  cards: (owner: string): QueryKey => ["cards", owner],
  /**
   * The first free deployer salt for an owner — the index the new-card
   * wizard deploys at, and what its expected card address is derived from.
   * Separate from {@link keys.cards} because it counts *discovered* cards
   * only (a manually-added card from another factory is not a salt this
   * owner has used).
   */
  nextSalt: (owner: string): QueryKey => ["cards", owner, "next-salt"],
  /**
   * Whether a contract runs the Mooring card WASM (its instance's code hash).
   * Card code is immutable, so this never changes for an address.
   */
  cardCode: (address: string): QueryKey => ["card", address, "code"],
  /** A single card's `info()` read. */
  info: (address: string): QueryKey => ["card", address, "info"],
  /** A single card's `merchants()` allowlist read. */
  merchants: (address: string): QueryKey => ["card", address, "merchants"],
  /**
   * A USDC (SAC) balance read for any address. Used for the *owner's*
   * wallet balance (the Fund sheet's quick picks, the withdraw/cancel
   * trustline check) — a card's own balance already comes back inside
   * `info()`, so it is keyed by `info`, not here.
   */
  balance: (address: string): QueryKey => ["balance", address],
  /** A card's indexed activity feed (paged). Invalidated by every write to the card. */
  activity: (address: string): QueryKey => ["card", address, "activity"],
  /** A card's indexed merchants with their verified labels. */
  indexedMerchants: (address: string): QueryKey => ["card", address, "indexed-merchants"],
  /** The owner session and the owner-only alert data (`lib/query/alerts.ts`). */
  alerts: {
    session: ["alerts", "session"] as QueryKey,
    settings: (card: string): QueryKey => ["alerts", "settings", card],
    log: (card: string): QueryKey => ["alerts", "log", card],
  },
};
