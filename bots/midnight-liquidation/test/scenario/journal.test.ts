import type { JournalEntry, JournalWrite } from '@repo/engine';

import { decode, encode } from '@repo/engine';
import { replay } from '@repo/engine/replay';
import { until } from '@repo/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';

import type { Position } from './bot';

import { positionKey, startBot } from './bot';

type Bot = Awaited<ReturnType<typeof startBot>>;

const bots: Bot[] = [];
afterEach(async () => {
  for (const bot of bots.splice(0)) await bot.shutdown();
});

const STANDING = 20;
const HEADS = 6;
/** Every entry a head journals with the standing set unchanged; one rewritten reading costs ~1.5 KB. */
const HEAD_BUDGET_BYTES = 12 * 1024;

/** A matured position with no collateral to seize: liquidatable every head, never planned. */
const unsizable = (index: number): Position => ({
  market: 0,
  borrower: `0x${(index + 1).toString(16).padStart(40, '0')}`,
  slots: [0],
  unhealthy: false,
  amount: 0n,
});

const worldWrites = (journal: readonly JournalEntry[]) =>
  journal.flatMap((entry) =>
    entry.kind === 'step' ? entry.writes.filter((write) => write.node === 'world.reads') : [],
  );

const bytesOf = (entries: readonly JournalEntry[]) =>
  entries.reduce((sum, entry) => sum + Buffer.byteLength(encode(entry)), 0);

const changedKeys = (write: JournalWrite) =>
  'delta' in write ? Object.keys(write.delta.entries) : ['<whole write>'];

describe("the Midnight liquidator's journal", () => {
  it('journals an unchanged unsizable position once, not on every head, and still journals a change', async () => {
    const journal: JournalEntry[] = [];
    const bot = await startBot({
      maturity: 0n,
      journal: {
        sink: {
          append: async (entry) => void journal.push(decode(encode(entry)) as JournalEntry),
          finalize: async () => {},
        },
        capacityBytes: 100_000_000,
      },
    });
    bots.push(bot);
    const positions = Array.from({ length: STANDING }, (_, index) => unsizable(index));
    for (const position of positions)
      bot.alive.set(positionKey(position.market, position.borrower), position);
    await until(() => bot.state().lifecycle.kind === 'running', 'the kernel running');

    const readsAfter = async (before: number) => {
      bot.chain.mine(false);
      await until(() => worldWrites(journal).length > before, 'a journaled world read');
      return worldWrites(journal).slice(before);
    };
    await until(() => worldWrites(journal).length > 0, 'the first world read');
    expect(worldWrites(journal)[0]).toMatchObject({ value: { coverage: 'complete' } });

    const standing = positionKey(positions[0]!.market, positions[0]!.borrower);
    for (let head = 0; head < HEADS; head++) {
      const from = journal.length;
      const [write] = await readsAfter(worldWrites(journal).length);
      expect(bytesOf(journal.slice(from))).toBeLessThan(HEAD_BUDGET_BYTES);
      expect(changedKeys(write!)).toStrictEqual([]);
      expect(Buffer.byteLength(encode(write!))).toBeLessThan(1_024);
      const block = bot.chain.blockAt(bot.chain.height);
      expect(bot.runner.read(bot.nodes.positions)?.keys[standing]).toMatchObject({
        basis: { block: block.number, blockTimestamp: block.timestamp },
      });
      expect(bot.runner.read(bot.nodes.sizing)?.keys[standing]).toMatchObject({
        status: 'present',
        value: { plans: [], block: block.number },
      });
    }
    expect(bot.world.quotes).toBe(0);

    const changed = positions[3]!;
    changed.unhealthy = true;
    const [write] = await readsAfter(worldWrites(journal).length);
    expect(changedKeys(write!)).toStrictEqual([positionKey(changed.market, changed.borrower)]);

    expect(replay(bot.graph, journal)).toMatchObject({ ok: true });
  }, 30_000);
});
