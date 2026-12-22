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

/**
 * Removes the lock of a crashed holder, `stale`, and nothing else. Another
 * process may have taken it over since `stale` was read, so the file is read
 * again, then renamed — of several takers one gets the file — and checked once
 * more before it is deleted. A rename that caught a new owner's lock after
 * all puts it back.
 */
async function removeStale(lock: string, stale: Hold): Promise<void> {
  if (!sameHold(await readHold(lock), stale)) return;
  const aside = `${lock}.${randomUUID()}`;
  try {
    await fs.rename(lock, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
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
}

/** Creates the lock with `token` in it; `false` when it is already held. */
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

/**
 * Runs `fn` while holding `<stateDir>/spend.lock`, a file created with
 * `O_EXCL` so one holder at a time — across instances and processes —
 * gets it. Retries every 50 ms for up to 2 000 ms, then throws; a lock
 * older than 30 s is treated as stale and replaced. The file holds a random
 * owner token: a takeover removes only the lock it judged stale, and a holder
 * removes only its own when `fn` settles, whether it resolves or throws.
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
    if (Date.now() - held.mtimeMs > LOCK_STALE_MS) {
      await removeStale(lock, held);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`could not acquire ${lock} within ${LOCK_TIMEOUT_MS} ms (held by another mooring process?)`);
    }
    await sleep(LOCK_RETRY_MS);
  }
  try {
    return await fn();
  } finally {
    // Held past the stale limit, the lock may be another owner's by now.
    if ((await readHold(lock))?.token === token) await fs.rm(lock, { force: true });
  }
}
