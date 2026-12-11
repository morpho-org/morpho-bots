import type { JournalEntry } from '@repo/engine';
import type { KernelEffects } from '@repo/kernel';
import type { FakeChain } from '@repo/kernel/testing';
import type { Hex } from 'viem';

import { describeGraph } from '@repo/engine';
import { replay } from '@repo/engine/replay';
import { until } from '@repo/engine/testing';
import { LIVE_PART_BYTES } from '@repo/kit';
import { journaledSteps, liveGraph, liveSteps } from '@repo/kit/testing';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';

import { crossedBook, marketAt, resolutionOf, startBot } from './bot';

type Bot = Awaited<ReturnType<typeof startBot>>;

const bots: Bot[] = [];
afterEach(async () => {
  for (const bot of bots.splice(0)) await bot.shutdown();
});

const KEY: Hex = `0x${'4c'.repeat(32)}`;

/** Effects whose signer signs every transaction for real with {@link KEY}, as a live bot's does. */
const signingEffects = (signed: Map<string, string>, calldata: string[]) => (chain: FakeChain) => {
  const fake = chain.effects;
  const account = privateKeyToAccount(KEY);
  const effects: KernelEffects = {
    ...fake,
    signTx: async (payload, bid, guard) => {
      const tx = await fake.signTx(payload, bid, guard);
      if (tx === 'capped') return tx;
      calldata.push(payload.data);
      const raw = await account.signTransaction({
        chainId: 8453,
        type: 'eip1559',
        to: payload.to as Hex,
        data: payload.data as Hex,
        value: payload.value,
        nonce: bid.nonce,
        gas: 1_000_000n,
        maxFeePerGas: tx.bid.maxFeePerGas,
        maxPriorityFeePerGas: tx.bid.maxPriorityFeePerGas,
      });
      signed.set(raw, tx.raw);
      return { ...tx, raw };
    },
    broadcast: (raw, guard) => fake.broadcast(signed.get(raw) ?? raw, guard),
  };
  return effects;
};

/**
 * Every byte-aligned 32-byte window of the calldata that is not mostly zero, so nested calls' words
 * count whatever their selectors' offset, and none could appear by coincidence.
 */
const distinctiveWords = (data: string) =>
  Array.from({ length: Math.max(0, (data.length - 2 - 64) / 2 + 1) }, (_, byte) =>
    data.slice(2 + 2 * byte, 2 + 2 * byte + 64),
  ).filter((word) => word.replace(/0/g, '').length >= 8);

const liveLines = (bot: Bot) => bot.lines.filter((line) => line.event.startsWith('live.'));

describe("the crossed-books resolver's live log", () => {
  it('logs live lines that hold no signed bytes, calldata, key or failure text, rebuild every journaled step, and replays its journal unchanged', async () => {
    const signed = new Map<string, string>();
    const calldata: string[] = [];
    const journal: JournalEntry[] = [];
    const bot = await startBot({
      effects: signingEffects(signed, calldata),
      journal: {
        sink: { append: async (entry) => void journal.push(entry), finalize: async () => {} },
        capacityBytes: 10_000_000,
      },
    });
    bots.push(bot);
    await until(() => bot.state().lifecycle.kind === 'running', 'the kernel running');
    bot.world.listFails = true;
    bot.chain.mine();
    await until(() => bot.events('tick.error').length > 0, 'a failed scan');
    bot.world.listFails = false;
    const reverting = marketAt(0);
    bot.books.set(reverting, crossedBook(reverting));
    bot.reverts.add(reverting);
    const books = [1, 2].map((index) => {
      const market = marketAt(index);
      const book = crossedBook(market);
      bot.books.set(market, book);
      return book;
    });
    bot.mining(true);
    await until(() => bot.mined.length >= 2, 'both crossings resolved');
    await until(() => liveLines(bot).some((line) => line.event === 'live.flow'), 'a live flow');
    await bot.shutdown();
    const before = liveLines(bot).length;
    bot.live.flush();
    expect(liveLines(bot).length).toBeGreaterThan(before);

    const lines = liveLines(bot);
    const text = JSON.stringify(lines);
    expect(signed.size).toBeGreaterThan(0);
    expect(calldata.flatMap(distinctiveWords).length).toBeGreaterThan(0);
    const secrets = [
      ...[...signed.keys()].map((raw) => raw.slice(2)),
      ...calldata.flatMap(distinctiveWords),
      ...[...books, crossedBook(reverting)].flatMap((book) => distinctiveWords(resolutionOf(book))),
      KEY.slice(2),
      'the markets API is down',
      'NotCrossed',
      'reason',
    ];
    for (const secret of secrets) expect(text).not.toContain(secret);

    const graph = liveGraph(lines);
    const described = describeGraph(bot.graph);
    expect(graph?.nodes.map((node) => node.id)).toStrictEqual(
      described.nodes.map((node) => node.id),
    );
    expect(liveSteps(lines, graph)).toStrictEqual(journaledSteps(journal));
    for (const flow of lines.filter((line) => ['live.flow', 'live.graph'].includes(line.event)))
      expect(Buffer.byteLength(JSON.stringify(flow.fields))).toBeLessThanOrEqual(LIVE_PART_BYTES);

    const journaled = JSON.stringify(journal, (_, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    );
    for (const raw of signed.keys()) expect(journaled).toContain(raw.slice(2));

    const replayed = replay(bot.graph, journal);
    expect(replayed).toMatchObject({ ok: true });
    expect(replayed.ok && replayed.steps).toBeGreaterThan(20);
  }, 30_000);
});
