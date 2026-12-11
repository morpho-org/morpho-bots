import type { IMarket } from '@morpho-org/midnight-sdk';
import type { Hex } from 'viem';

import { MarketUtils } from '@morpho-org/midnight-sdk';
import { blueBuyCallbackData } from '@repo/validators';
import { zeroAddress } from 'viem';
import { describe, expect, test } from 'vitest';

import type { SharedPreparationReading } from '../../../src/application/engine/shared-ladder-preparation';
import type { WorldOwnership } from '../../../src/application/engine/world';
import type { LadderQuoteSet } from '../../../src/domain/ladder';

import { prepareSharedLadder } from '../../../src/application/engine/shared-ladder-preparation';
import { validateLadderConfig } from '../../../src/domain/ladder';
import { ladderDeskKey } from '../../../src/domain/ladder-desk';
import { groupStates } from '../../infrastructure/ladder/ladder-publication.fixtures';
import { market, maker, maturity, NOW, ratifier } from './preparation.fixtures';

const memberMarket = (oracle: string): IMarket => {
  const base = market();
  return {
    ...base,
    params: {
      ...base.params,
      collateralParams: [{ ...base.params.collateralParams[0]!, oracle: oracle as Hex }],
    },
  };
};
const marketA = memberMarket('0x6666666666666666666666666666666666666666');
const marketB = memberMarket('0x7777777777777777777777777777777777777777');
const a = MarketUtils.toId(marketA.params).toLowerCase() as Hex;
const b = MarketUtils.toId(marketB.params).toLowerCase() as Hex;
const deskId = ladderDeskKey([a, b]);
const config = (marketId: Hex) =>
  validateLadderConfig({
    marketId,
    quotePremiumBps: 0n,
    spreadBps: 200n,
    stepBps: 100n,
    rungCount: 2,
    sizeSkewBps: 0n,
    lowerRateBudgetAssets: 10n,
    higherRateBudgetAssets: 40n,
    targetMarketExposureAssets: 100n,
    maximumTotalExposureAssets: 200n,
    minimumOfferAssets: 1n,
    groupMode: 'shared-rung',
    loopIntervalSeconds: 60,
    bookCrossedCooldownSeconds: 180,
    movementToleranceBps: 10n,
    minimumRateBps: 0n,
    maximumRateBps: 2_000n,
    sharedLendBudget: true,
  });
/** A rate range so narrow that one second before maturity no aligned tick falls in it. */
const narrow = (marketId: Hex) =>
  validateLadderConfig({
    ...config(marketId),
    spreadBps: 2n,
    stepBps: 1n,
    rungCount: 1,
    minimumRateBps: 399n,
    maximumRateBps: 401n,
  });
const quote = (
  marketId: Hex,
  side: 'lower' | 'higher',
  rungs: readonly { index: number; rateBps: bigint; assets: bigint }[],
): LadderQuoteSet => ({
  marketId,
  centerRateBps: 500n,
  groupMode: 'shared-rung',
  lower: side === 'lower' ? rungs : [],
  higher: side === 'higher' ? rungs : [],
});
const buys = [
  { index: 0, rateBps: 600n, assets: 20n },
  { index: 1, rateBps: 700n, assets: 20n },
];

const reading = (ownership: Partial<WorldOwnership> = {}): SharedPreparationReading => ({
  block: { number: 100n, timestamp: NOW },
  ownership: {
    ladderPublications: [],
    ladderGroupStates: groupStates(ownership.ladderPublications ?? []),
    accepted: {},
    bootstrapGroupIds: [],
    bootstrapOffers: [],
    heldBuyGroups: [],
    retiredGroupIds: [],
    ...ownership,
  },
  groups: [],
  books: { [a]: [], [b]: [] },
  markets: { [a]: marketA, [b]: marketB },
  consumed: {},
});

const prepare = (
  components: Record<string, readonly LadderQuoteSet[]>,
  parameters: {
    reading?: SharedPreparationReading;
    cancellationFits?: (groups: readonly Hex[]) => boolean;
    configs?: Parameters<typeof prepareSharedLadder>[0]['configs'];
    callback?: Parameters<typeof prepareSharedLadder>[0]['callback'];
  } = {},
) =>
  prepareSharedLadder({
    reading: parameters.reading ?? reading(),
    request: { deskId, marketIds: [a, b], block: 100, components },
    configs: parameters.configs ?? { [a]: config(a), [b]: config(b) },
    maker,
    ratifier,
    v0OfferGroupIds: [],
    cancellationFits: parameters.cancellationFits ?? (() => true),
    callback: parameters.callback,
  });

describe('prepareSharedLadder', () => {
  test('publishes each buy rung as one group across every member at one cap', () => {
    const prepared = prepare({ buys: [quote(a, 'higher', buys), quote(b, 'higher', buys)] });
    const funded = prepared.publication!.components.buys!.funded;
    expect(
      funded.map((group) => [group.rungIndexes, group.cap, group.offers.map((o) => o.marketId)]),
    ).toEqual([
      [[0], 20n, [a, b]],
      [[1], 20n, [a, b]],
    ]);
    const tree = prepared.publication!.tree;
    for (const group of funded) {
      const offers = tree.offers.filter((offer) => offer.group === group.groupId);
      expect(offers.map((offer) => [offer.buy, offer.maxUnits])).toEqual([
        [true, 20n],
        [true, 20n],
      ]);
    }
  });

  test('names the callback on every member’s buys with one market’s params, and on no sell', () => {
    const callback = {
      address: '0x9999999999999999999999999999999999999999' as Hex,
      marketParams: {
        loanToken: marketA.params.loanToken,
        collateralToken: '0x5555555555555555555555555555555555555555' as Hex,
        oracle: '0x6666666666666666666666666666666666666666' as Hex,
        irm: '0x8888888888888888888888888888888888888888' as Hex,
        lltv: 860_000_000_000_000_000n,
      },
    };
    const prepared = prepare(
      {
        buys: [quote(a, 'higher', buys), quote(b, 'higher', buys)],
        [`sells:${a}`]: [quote(a, 'lower', [{ index: 0, rateBps: 400n, assets: 5n }])],
      },
      { callback },
    );
    const offers = prepared.publication!.tree.offers;
    expect(
      new Set(
        offers
          .filter((offer) => offer.buy)
          .map((offer) => `${offer.callback}:${offer.callbackData}`),
      ),
    ).toEqual(new Set([`${callback.address}:${blueBuyCallbackData(callback.marketParams)}`]));
    expect(
      offers
        .filter((offer) => offer.buy)
        .map((offer) => MarketUtils.toId(offer.market).toLowerCase()),
    ).toEqual(expect.arrayContaining([a, b]));
    expect(
      offers.filter((offer) => !offer.buy).map((offer) => [offer.callback, offer.callbackData]),
    ).toEqual([[zeroAddress, '0x']]);
  });

  test('signs a member’s buys to expire the second before its sell-only date', () => {
    const sellOnlyFrom = NOW + 3_600n;
    const configs = { [a]: config(a), [b]: validateLadderConfig({ ...config(b), sellOnlyFrom }) };
    const components = { buys: [quote(a, 'higher', buys), quote(b, 'higher', buys)] };
    const prepared = prepare(components, { configs });
    expect(
      new Set(
        prepared.publication!.tree.offers.map(
          (offer) => `${MarketUtils.toId(offer.market).toLowerCase()}@${offer.expiry}`,
        ),
      ),
    ).toEqual(new Set([`${a}@${maturity}`, `${b}@${sellOnlyFrom - 1n}`]));
    expect(
      prepare(components, {
        configs,
        reading: { ...reading(), block: { number: 100n, timestamp: sellOnlyFrom - 300n } },
      }),
    ).toEqual({ preparedAtTimestamp: sellOnlyFrom - 300n, withdrawnSides: { [b]: ['higher'] } });
  });

  test('publishes each member’s sells reduce-only, one group per rung, in that market', () => {
    const prepared = prepare({
      [`sells:${a}`]: [
        quote(a, 'lower', [
          { index: 0, rateBps: 400n, assets: 5n },
          { index: 1, rateBps: 300n, assets: 5n },
        ]),
      ],
    });
    const funded = prepared.publication!.components[`sells:${a}`]!.funded;
    expect(funded).toHaveLength(2);
    const offers = prepared.publication!.tree.offers;
    expect(offers.every((offer) => !offer.buy && offer.reduceOnly)).toBe(true);
    expect(new Set(offers.map((offer) => offer.group)).size).toBe(2);
  });

  test('omits a rung for every member once one member signs it at its last kept rung’s tick', () => {
    const colliding = [
      { index: 0, rateBps: 600n, assets: 20n },
      { index: 1, rateBps: 600n, assets: 20n },
    ];
    const prepared = prepare({ buys: [quote(a, 'higher', buys), quote(b, 'higher', colliding)] });
    expect(prepared.publication!.components.buys!.funded.map((group) => group.rungIndexes)).toEqual(
      [[0]],
    );
  });

  test('refuses shared buys whose caps differ across members', () => {
    const unequal = [
      { index: 0, rateBps: 600n, assets: 19n },
      { index: 1, rateBps: 700n, assets: 20n },
    ];
    expect(() =>
      prepare({ buys: [quote(a, 'higher', buys), quote(b, 'higher', unequal)] }),
    ).toThrow(expect.objectContaining({ operation: 'shared-group-reconciliation' }));
  });

  test('refuses a tree the desk could not cancel in one transaction with what it keeps', () => {
    expect(() =>
      prepare(
        { buys: [quote(a, 'higher', buys), quote(b, 'higher', buys)] },
        { cancellationFits: (groups) => groups.length < 2 },
      ),
    ).toThrow(expect.objectContaining({ operation: 'oversized-cancellation' }));
  });

  test('withdraws a member’s side whose window holds no tick at its block, and says so', () => {
    const late = { ...reading(), block: { number: 100n, timestamp: maturity - 1n } };
    const prepared = prepare(
      { [`sells:${a}`]: [quote(a, 'lower', [{ index: 0, rateBps: 400n, assets: 5n }])] },
      { reading: late, configs: { [a]: narrow(a), [b]: narrow(b) } },
    );
    expect(prepared.publication).toBeUndefined();
    expect(prepared.withdrawnSides).toEqual({ [a]: ['lower'] });
  });

  test('publishes nothing once no rung is left', () => {
    expect(prepare({ buys: [] }).publication).toBeUndefined();
  });

  test('moves only the colliding member’s buys below its new sells, dropping a merged rung desk-wide', () => {
    const tight = [
      { index: 0, rateBps: 600n, assets: 20n },
      { index: 1, rateBps: 606n, assets: 20n },
    ];
    const prepared = prepare({
      [`sells:${a}`]: [quote(a, 'lower', [{ index: 0, rateBps: 594n, assets: 5n }])],
      buys: [quote(a, 'higher', tight), quote(b, 'higher', tight)],
    }).publication!;
    expect(prepared.components[`sells:${a}`]!.funded.flatMap((group) => group.offers)).toEqual([
      { marketId: a, tick: 4_440n },
    ]);
    expect(
      prepared.components.buys!.funded.map((group) => [group.rungIndexes, group.offers]),
    ).toEqual([
      [
        [0],
        [
          { marketId: a, tick: 4_436n },
          { marketId: b, tick: 4_440n },
        ],
      ],
    ]);
  });

  test('clears new buys of the desk’s retained sells', () => {
    const sellsAt = prepare({
      [`sells:${a}`]: [quote(a, 'lower', [{ index: 0, rateBps: 650n, assets: 5n }])],
    }).publication!;
    const retained: WorldOwnership['ladderPublications'][number] = {
      intentId: `${deskId}#run.0`,
      deskId,
      status: 'confirmed' as const,
      components: {
        [`sells:${a}`]: {
          quotes: sellsAt.components[`sells:${a}`]!.quotes,
          funded: sellsAt.components[`sells:${a}`]!.funded,
        },
      },
    };
    const sellTick = retained.components[`sells:${a}`]!.funded[0]!.offers[0]!.tick;
    const prepared = prepare(
      { buys: [quote(a, 'higher', buys), quote(b, 'higher', buys)] },
      {
        reading: {
          ...reading({ ladderPublications: [retained] }),
          consumed: { [retained.components[`sells:${a}`]!.funded[0]!.groupId]: 0n },
        },
      },
    );
    const buyTicksInA = prepared
      .publication!.components.buys!.funded.flatMap((group) => group.offers)
      .filter((offer) => offer.marketId === a)
      .map((offer) => offer.tick);
    expect(buyTicksInA.every((tick) => tick < sellTick)).toBe(true);
  });
});
