import { setTimeout as sleep } from 'node:timers/promises';
import { vi } from 'vitest';

import type { AnvilHandle } from './anvil';

/** How far the pinned wall clock runs ahead of the fork's head, as a node's clock runs past its blocks. */
export const WALL_CLOCK_LEAD_SECONDS = 150n;

/** A journal that keeps nothing, for a run whose evidence no test reads back. */
export const discardingJournal = {
  sink: { append: async () => {}, finalize: async () => {} },
  capacityBytes: 100_000_000,
};

/**
 * Pins the wall clock {@link WALL_CLOCK_LEAD_SECONDS} past the head again. Anvil adds a second per
 * mined block, so a clock that stayed pinned would fall behind the head as the suite mines.
 */
export const followHead = async (handle: AnvilHandle) => {
  const { timestamp } = await handle.client.getBlock({ blockTag: 'latest' });
  vi.setSystemTime(new Date(Number(timestamp + WALL_CLOCK_LEAD_SECONDS) * 1_000));
};

/** How far Anvil's `safe` block trails its head; automine adds no block without a transaction. */
const ANVIL_SAFE_LAG_BLOCKS = 32;

/**
 * Makes every transaction so far safe, as a fresh enrollment needs before the kernel takes a
 * nonce, without mining while a one-shot command then reads the world.
 */
export const finalizeHead = async (handle: AnvilHandle) => {
  await handle.client.mine({ blocks: ANVIL_SAFE_LAG_BLOCKS });
  await followHead(handle);
};

/**
 * Mines while `work` runs, failing after `ms`. The kernel's start waits for the signer's nonce to
 * be safe ({@link ANVIL_SAFE_LAG_BLOCKS}), and a clean stop for its cancellations to be final. A
 * tick skips while the last block is still mining, so a slow Anvil never queues blocks ahead of the
 * next caller's transaction.
 */
export const whileMining = async <T>(
  handle: AnvilHandle,
  work: Promise<T>,
  { what, ms = 120_000 }: { what: string; ms?: number },
) => {
  let mining = false;
  const miner = setInterval(() => {
    if (mining) return;
    mining = true;
    void handle.client
      .mine({ blocks: 1 })
      .then(() => followHead(handle))
      .catch(() => {})
      .finally(() => (mining = false));
  }, 250);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
    clearInterval(miner);
  }
};

/** Deadlines run on the monotonic clock, since the suite pins `Date`. */
export const until = async (done: () => boolean, what: string, ms = 120_000) => {
  const deadline = performance.now() + ms;
  while (!done()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};
