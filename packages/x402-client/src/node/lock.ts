/*
 * The spend lock: `<stateDir>/spend.lock`, created with `O_EXCL`.
 *
 * Creating a file is atomic, but replacing a crashed holder's lock takes
 * several steps, so takeovers are serialised by a second `O_EXCL` file,
 * `spend.lock.takeover`: only its owner renames a stale lock away, and it is
 * removed last. A holder that releases while a takeover is in progress waits
 * for it to end, because the takeover may have its lock renamed aside for a
 * moment and put it back. The marker of a crashed taker goes stale after the
 * same 30 s as the lock.
 *
 * What remains: "read the token, then remove the file" is not atomic. A
 * holder that kept the lock for more than 30 s and is taken over exactly
 * between those two steps of its release removes the new owner's lock, and two
 * processes can then be inside at once. The same holds for a taker stalled for
 * more than 30 s and its marker, and for a holder past 30 s that releases
 * between a taker's re-read and its rename (the new owner's lock is moved
 * aside, a third process may acquire, and the put-back fails). Two contenders
 * clearing the same crashed marker may also remove a fresh one. Nothing here
 * holds a lock or a marker for that long. While a crashed taker's marker is
 * still fresh (up to 30 s), every release waits its full 2 s budget.
 */
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

/** Retry interval while another holder has the lock. */
export const LOCK_RETRY_MS = 50;
/** How long to wait for the lock before giving up. */
export const LOCK_TIMEOUT_MS = 2_000;
/** A lock whose mtime is older than this was left by a crashed holder and is replaced. */
export const LOCK_STALE_MS = 30_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** What identifies one hold of the lock: its owner's token and when it was written. */
interface Hold {
  token: string;
  mtimeMs: number;
}

/** The hold `file` records, or `null` when the file is gone. */
async function readHold(file: string): Promise<Hold | null> {
  try {
    const token = await fs.readFile(file, "utf8");
    const { mtimeMs } = await fs.stat(file);
    return { token, mtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** The mtime tells two holds apart whose token was not written (yet). */
const sameHold = (a: Hold | null, b: Hold): boolean => a?.token === b.token && a.mtimeMs === b.mtimeMs;

/** Creates `lock` (the lock or the takeover marker) with `token` in it; `false` when it is already held. */
async function tryAcquire(lock: string, token: string): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await fs.open(lock, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    await handle.writeFile(token);
  } catch (err) {
    // Without its token the lock could not be released: give it back.
    await fs.rm(lock, { force: true });
    throw err;
  } finally {
    await handle.close();
  }
  return true;
}

/** Removes `file` when it still records `token`; whether it did. */
async function removeOwn(file: string, token: string): Promise<boolean> {
  if ((await readHold(file))?.token !== token) return false;
  await fs.rm(file, { force: true });
  return true;
}

const isStale = (hold: Hold): boolean => Date.now() - hold.mtimeMs > LOCK_STALE_MS;

const takeoverMarker = (lock: string): string => `${lock}.takeover`;

/**
 * Removes the lock of a crashed holder, `stale`, and nothing else. `false`
 * when another process is taking it over: the caller waits like for any held
 * lock. Under the marker the lock is read again, renamed aside and checked
 * once more before it is deleted: its holder may have been slow, not dead,
 * and released it to a new owner in between. A rename that caught a new
 * owner's lock puts it back before the marker is removed.
 */
async function removeStale(lock: string, stale: Hold): Promise<boolean> {
  const marker = takeoverMarker(lock);
  const token = randomUUID();
  if (!(await tryAcquire(marker, token))) {
    const held = await readHold(marker);
    // Left by a crashed taker; removed only if it is still that one.
    if (held && isStale(held) && sameHold(await readHold(marker), held)) await fs.rm(marker, { force: true });
    return false;
  }
  try {
    if (!sameHold(await readHold(lock), stale)) return true;
    const aside = `${lock}.${randomUUID()}`;
    try {
      await fs.rename(lock, aside);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw err;
    }
    try {
      if (!sameHold(await readHold(aside), stale)) {
        // `link` never overwrites a lock created in the meantime.
        await fs.link(aside, lock).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "EEXIST") throw err;
        });
      }
    } finally {
      await fs.rm(aside, { force: true });
    }
    return true;
  } finally {
    await removeOwn(marker, token);
  }
}

/**
 * Removes this holder's lock. While a takeover is in progress the lock may be
 * renamed aside and put back at any step, so the release looks again until the
 * takeover has ended (its marker is gone or stale), for at most
 * `LOCK_TIMEOUT_MS`.
 */
async function release(lock: string, token: string): Promise<void> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    // Read before the lock: a takeover that starts after this sees our live lock and leaves it alone.
    const takeover = await readHold(takeoverMarker(lock));
    // Held past the stale limit, the lock may be another owner's by now.
    await removeOwn(lock, token);
    if (!takeover || isStale(takeover) || Date.now() >= deadline) return;
    await sleep(LOCK_RETRY_MS);
  }
}

/**
 * Runs `fn` while holding `<stateDir>/spend.lock`, a file created with
 * `O_EXCL` so one holder at a time — across instances and processes —
 * gets it. Retries every 50 ms for up to 2 000 ms, then throws; a lock
 * older than 30 s is treated as stale and replaced. The file holds a random
 * owner token: a takeover removes only the lock it judged stale (one takeover
 * at a time, see the top of this file), and a holder removes only its own when
 * `fn` settles, whether it resolves or throws.
 */
export async function withLock<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  await fs.mkdir(stateDir, { recursive: true });
  const lock = path.join(stateDir, "spend.lock");
  const token = randomUUID();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (!(await tryAcquire(lock, token))) {
    const held = await readHold(lock);
    // Released between our open and read: try again at once.
    if (!held) continue;
    if (isStale(held) && (await removeStale(lock, held))) continue;
    if (Date.now() >= deadline) {
      throw new Error(`could not acquire ${lock} within ${LOCK_TIMEOUT_MS} ms (held by another mooring process?)`);
    }
    await sleep(LOCK_RETRY_MS);
  }
  try {
    return await fn();
  } finally {
    await release(lock, token);
  }
}
