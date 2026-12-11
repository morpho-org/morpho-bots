import type { BackoffPolicy } from '@repo/controller';
import type { KernelEffects, TxPayload } from '@repo/kernel';
import type { Hex } from 'viem';

import { discardingJournal } from '@repo/engine/testing';
import { FakeChain, MemoryStore } from '@repo/kernel/testing';
import { poisoned, recordLogs, scenarioHosting, SECRET } from '@repo/kit/testing';
import { crossedBooksValidator } from '@repo/validators';
import { BaseError, encodeAbiParameters, getAddress, pad } from 'viem';

import type {
  ListedMarket,
  MarketId,
  TakeableBook,
  TakeableOffer,
} from '../../src/domain/order-book';

import { MatchingService } from '../../src/domain/matching.service';
import { ViemResolverEncoder } from '../../src/infrastructure/resolver/resolver.encoder';
import { startResolver } from '../../src/run';
import { makeOffer } from '../fixtures/offers';

export const RESOLVER = getAddress('0x1111111111111111111111111111111111111111');
/** The Midnight the offer fixtures name. */
const MIDNIGHT = getAddress('0x3333333333333333333333333333333333333333');
const ACCOUNT = getAddress('0x9999999999999999999999999999999999999999');
const MINIMUM_PROFIT = 1n;

export const marketAt = (index: number): MarketId => pad(`0x${(index + 0x100).toString(16)}`);

const offerIn = (marketId: MarketId, offer: TakeableOffer, midnight: Hex): TakeableOffer => ({
  ...offer,
  marketId,
  offer: {
    ...offer.offer,
    market: { ...offer.offer.market, midnight, maturity: BigInt(marketId) },
  },
});

/** Books that cross by two ticks, on this bot's Midnight unless `midnight` says otherwise. */
export const crossedBook = (marketId: MarketId, midnight: Hex = MIDNIGHT): TakeableBook => ({
  asks: [offerIn(marketId, makeOffer('ask', 10n, { units: 3n }), midnight)],
  bids: [offerIn(marketId, makeOffer('bid', 12n, { units: 3n }), midnight)],
});

const matching = new MatchingService();
const encoder = new ViemResolverEncoder();

/** The calldata the bot computes for `book`. */
export const resolutionOf = (book: TakeableBook) =>
  encoder.encode(matching.match({ ...book, maxMatches: 10 }), MINIMUM_PROFIT);

/**
 * The resolver against a fake chain and fake APIs: `books` are the listed markets and their takeable
 * books. A resolution simulates while its market is not in `reverts`, and a mined one of a market's
 * current books succeeds and empties them.
 */
export const startBot = async (
  parameters: {
    effects?: (chain: FakeChain) => KernelEffects;
    reservations?: number;
    backoff?: BackoffPolicy;
    journal?: Parameters<typeof startResolver>[0]['journal'];
    worldValidMs?: number;
  } = {},
) => {
  const chain = new FakeChain();
  const store = new MemoryStore();
  const books = new Map<MarketId, TakeableBook>();
  const reverts = new Set<MarketId>();
  const mined: TxPayload[] = [];
  const { lines, logger } = recordLogs();
  const world = { listFails: false, listEscapes: false };
  const marketOf = (data: Hex) =>
    [...books].find(([, book]) => resolutionOf(book) === data.toLowerCase())?.[0];
  chain.onMined = (payload) => {
    mined.push(payload);
    const market = marketOf(payload.data as Hex);
    if (market === undefined) return 'reverted';
    books.delete(market);
    return 'success';
  };
  const bot = await startResolver({
    journal: parameters.journal ?? discardingJournal,
    kernel: {
      ...scenarioHosting({
        chain,
        store,
        account: ACCOUNT,
        targets: [RESOLVER],
        validator: crossedBooksValidator({ resolver: RESOLVER, midnight: MIDNIGHT }),
      }),
      ...(parameters.effects && { effects: parameters.effects(chain) }),
    },
    scan: {
      listMarkets: async () => {
        if (world.listFails) throw new Error('the markets API is down');
        if (world.listEscapes)
          return {
            [Symbol.iterator]: () => {
              throw poisoned(new Error(`refused ${SECRET}`));
            },
          } as unknown as readonly ListedMarket[];
        return [...books.keys()].map((marketId) => ({ marketId }));
      },
      getBook: async (marketId) => books.get(marketId) ?? { asks: [], bids: [] },
      simulate: async (data, at) => {
        if (chain.blockAt(at.number).hash !== at.hash) throw new Error('no block with that hash');
        const market = marketOf(data);
        if (market === undefined || reverts.has(market))
          throw new BaseError('execution reverted: NotCrossed');
        return encodeAbiParameters([{ type: 'uint256' }], [5n]);
      },
      maxMatches: 10,
      minimumProfit: MINIMUM_PROFIT,
    },
    resolver: RESOLVER,
    scanIntervalMs: 10,
    worldValidMs: parameters.worldValidMs ?? 60_000,
    backoff: parameters.backoff ?? { baseBlocks: 1, maxBlocks: 4 },
    runId: 'run',
    maxReservations: parameters.reservations ?? 1,
    logger,
  });
  const state = () => bot.runner.read(bot.nodes.kernel.nodes.state)!;
  return {
    ...bot,
    chain,
    books,
    reverts,
    mined,
    world,
    lines,
    state,
    mining: (on: boolean, include = true) => chain.mining(on, { include }),
    events: (event: string) => lines.filter((line) => line.event === event),
    shutdown: async () => {
      chain.mining(false);
      await bot.runner.abandon();
    },
  };
};
