/** The cards' current agent signers, cached so denial reports do not each cost an RPC read. */
export interface SignerCache {
  /**
   * The card's signer as a `G…` address; a failed read rejects and is not cached.
   * A cached signer other than `expected` is read again: the rotation may have been
   * indexed by another server instance.
   */
  get: (card: string, expected?: string) => Promise<string>;
  /** Forgets a card whose signer changed. */
  invalidate: (card: string) => void;
}

const MAX_CARDS = 10_000;

export function createSignerCache(deps: {
  read: (card: string) => Promise<string>;
  ttlMs?: number;
  /** Unix milliseconds. */
  now?: () => number;
}): SignerCache {
  const { read, ttlMs = 60_000, now = Date.now } = deps;
  const entries = new Map<string, { signer: string; until: number }>();
  let invalidations = 0;
  return {
    async get(card, expected) {
      const hit = entries.get(card);
      if (hit && hit.until > now() && (expected === undefined || hit.signer === expected)) return hit.signer;
      const before = invalidations;
      const signer = await read(card);
      // A read that an invalidation overtook may hold the old signer.
      if (before === invalidations) {
        if (entries.size >= MAX_CARDS) entries.clear();
        entries.set(card, { signer, until: now() + ttlMs });
      }
      return signer;
    },
    invalidate(card) {
      invalidations += 1;
      entries.delete(card);
    },
  };
}
