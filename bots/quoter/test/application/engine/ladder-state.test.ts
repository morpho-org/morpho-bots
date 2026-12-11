import type { Hex } from 'viem';

import { TickLib } from '@morpho-org/midnight-sdk';
import { describe, expect, test } from 'vitest';

import type { WorldReading } from '../../../src/application/engine/world';

import { exposureSnapshot } from '../../../src/application/engine/exposure';
import { ladderReading } from '../../../src/application/engine/ladder-state';
import { derive } from '../../../src/application/engine/world';
import { validateLadderConfig } from '../../../src/domain/ladder';
import { MAX_LOSS_FACTOR } from '../../../src/domain/loss-factor';
import { LadderAdapterError } from '../../../src/errors';
import { ownedPublication } from '../../infrastructure/ladder/ladder-publication.fixtures';
import { accounting, buyGroup, maker, marketId, world } from './world.fixtures';

const groupId: Hex = `0x${'77'.repeat(32)}`;
const config = validateLadderConfig({
  marketId,
  quotePremiumBps: 0n,
  spreadBps: 200n,
  stepBps: 100n,
  rungCount: 1,
  sizeSkewBps: 0n,
  lowerRateBudgetAssets: 10n,
  higherRateBudgetAssets: 10n,
  targetMarketExposureAssets: 1_000n,
  maximumTotalExposureAssets: 1_000n,
  minimumOfferAssets: 1n,
  groupMode: 'shared-rung',
  loopIntervalSeconds: 60,
  bookCrossedCooldownSeconds: 180,
  movementToleranceBps: 10n,
  minimumRateBps: 100n,
  maximumRateBps: 1_000n,
});

const read = (
  input: WorldReading,
  accepted?: ReadonlyMap<Hex, bigint>,
  marketConfig: typeof config = config,
) => {
  const scoped = { ...accounting, ...(accepted ? { acceptedLossFactor: accepted } : {}) };
  return ladderReading({
    world: input,
    exposure: derive(() => exposureSnapshot(input, scoped, LadderAdapterError)),
    config: marketConfig,
    accounting: scoped,
  });
};

const withLossFactor = (lossFactor: bigint): WorldReading => {
  const base = world({ book: { ok: true, value: [] } });
  const position = base.positions[marketId]!;
  return {
    ...base,
    positions: {
      ...base.positions,
      [marketId]: position.ok ? { ok: true, value: { ...position.value, lossFactor } } : position,
    },
  };
};

describe('ladderReading', () => {
  test('pairs the world block loss factor with the accepted value', () => {
    expect(read(withLossFactor(7n), new Map([[marketId, 7n]])).guard).toEqual({
      ok: true,
      value: { lossFactor: 7n, acceptedLossFactor: 7n, defaulted: false },
    });
  });

  test('reads nothing else once the guard halts lending', () => {
    const reading = read(withLossFactor(7n));

    expect(reading.guard).toEqual({
      ok: true,
      value: { lossFactor: 7n, acceptedLossFactor: 0n, defaulted: true },
    });
    expect(reading).not.toHaveProperty('active');
    expect(reading).not.toHaveProperty('market');
  });

  test('fails the guard closed on a loss factor above uint128', () => {
    expect(read(withLossFactor(MAX_LOSS_FACTOR + 1n)).guard).toEqual({
      ok: false,
      errorName: 'LadderAdapterError',
      adapterOperation: 'loss-factor-read',
    });
  });

  test('fails the market read with the guard when its position read failed', () => {
    const base = world({ book: { ok: true, value: [] } });
    const reading = read({
      ...base,
      positions: { ...base.positions, [marketId]: { ok: false, errorName: 'HttpRequestError' } },
    });

    expect(reading.guard).toEqual({ ok: false, errorName: 'HttpRequestError' });
    expect(reading.market).toEqual({ ok: false, errorName: 'HttpRequestError' });
  });

  test('fails the market, not the active ladder, when only the book failed', () => {
    const reading = read(world({ book: { ok: false, errorName: 'TypeError' } }));

    expect(reading.active).toEqual({ ok: true, value: { consumption: [] } });
    expect(reading.market).toEqual({ ok: false, errorName: 'TypeError' });
  });

  test('fails both the active ladder and the market when the offer groups failed', () => {
    const failure = {
      ok: false,
      errorName: 'LadderAdapterError',
      adapterOperation: 'offer-groups-timeout',
    } as const;
    const reading = read({ ...world({ book: { ok: true, value: [] } }), groups: failure });

    expect(reading.active).toEqual(failure);
    expect(reading.market).toEqual(failure);
  });

  test('derives capacities over every accounting market at the world block', () => {
    const reading = read(world({ book: { ok: true, value: [] } }));

    expect(reading.market).toMatchObject({
      ok: true,
      value: {
        creditAssets: 420n,
        otherMarketCreditAssets: 30n,
        observedTimestamp: 1_000_000n,
        maturityTimestamp: 2_000_000n,
      },
    });
  });

  test('zeroes the lend room from the minimum offer life before the date, keeping the credit for sale', () => {
    const marketAt = (sellOnlyFrom: bigint) => {
      const reading = read(
        world({ book: { ok: true, value: [] } }),
        undefined,
        validateLadderConfig({ ...config, sellOnlyFrom }),
      );
      if (reading.market?.ok !== true) throw new Error('market read failed');
      return reading.market.value;
    };
    const before = marketAt(1_000_301n);
    const from = marketAt(1_000_300n);

    expect(before.sellOnly).toBeUndefined();
    expect(before.higherRateCapacityAssets).toBeGreaterThan(0n);
    expect(from).toMatchObject({
      sellOnly: true,
      higherRateCapacityAssets: 0n,
      lowerRateCapacityAssets: before.lowerRateCapacityAssets,
      targetMarketCapacityAssets: before.lowerRateCapacityAssets,
    });
  });
});

describe('the own-bootstrap buy rate a ladder market must clear', () => {
  const now = 1_000_000n;
  const maturity = now + 31_536_000n;
  const secondGroupId: Hex = `0x${'78'.repeat(32)}`;
  const bootstrapGroup = (id: Hex, tick: bigint, consumed = 0n) => ({
    id,
    consumed,
    cap: { kind: 'units' as const, maximum: 100n },
    marketId,
    tick,
    maturity,
    continuousFeeCap: 0n,
    offers: [{ marketId, maker, buy: true, tick, maturity, continuousFeeCap: 0n }],
  });
  const rateOf = (tick: bigint) => TickLib.tickToApr(tick, maturity - now) / (10n ** 18n / 10_000n);
  const bindingRate = (
    groups: ReturnType<typeof bootstrapGroup>[],
    chainConsumed: Record<string, bigint> = {},
  ) => {
    const reading = read(
      world({
        groups,
        ownership: { bootstrapGroupIds: groups.map((group) => group.id) },
        consumed: chainConsumed,
        book: { ok: true, value: [] },
      }),
    );
    if (!reading.market?.ok) throw new TypeError('market reading failed');
    return reading.market.value.bootstrapBuyRateBps;
  };

  test('derives the rate of a live configured bootstrap group without persisted intent', () => {
    expect(bindingRate([bootstrapGroup(groupId, 500n)])).toBe(rateOf(500n));
  });

  test('selects the lowest rate when several own bootstrap buys are live', () => {
    expect(rateOf(600n)).toBeLessThan(rateOf(500n));
    expect(bindingRate([bootstrapGroup(groupId, 500n), bootstrapGroup(secondGroupId, 600n)])).toBe(
      rateOf(600n),
    );
  });

  test('reads liveness from chain consumption at the block, not from the index', () => {
    const indexedLiveSpentOnChain = bindingRate(
      [bootstrapGroup(groupId, 500n), bootstrapGroup(secondGroupId, 600n)],
      { [secondGroupId]: 100n },
    );
    const indexedSpentLiveOnChain = bindingRate(
      [bootstrapGroup(groupId, 500n), bootstrapGroup(secondGroupId, 600n, 100n)],
      { [secondGroupId]: 0n },
    );

    expect(indexedLiveSpentOnChain).toBe(rateOf(500n));
    expect(indexedSpentLiveOnChain).toBe(rateOf(600n));
  });
});

describe('the resting ladder a market reconstructs', () => {
  test('reads its groups consumption from the chain at the block, not from the index', () => {
    const sell = {
      id: groupId,
      consumed: 400n,
      cap: { kind: 'units' as const, maximum: 400n },
      offers: [{ marketId, maker, buy: false, tick: 4_520n }],
    };
    const reading = read(
      world({
        groups: [sell],
        ownership: {
          ladderPublications: [
            ownedPublication({
              status: 'confirmed',
              quote: {
                marketId,
                centerRateBps: 500n,
                referenceObservationId: 'hour:1',
                groupMode: 'shared-rung',
                lower: [{ index: 0, rateBps: 400n, assets: 400n }],
                higher: [],
              },
              groups: [{ groupId, side: 'lower', rungIndexes: [0], ticks: [4_520n] }],
            }),
          ],
        },
        consumed: { [groupId]: 100n },
        book: { ok: true, value: [] },
      }),
    );

    expect(reading.active).toMatchObject({
      ok: true,
      value: {
        quote: { lower: [{ index: 0, assets: 300n }] },
        consumption: [{ groupId, consumed: 100n, remainingUnits: 300n }],
      },
    });
  });
});

describe('what a ladder rests on', () => {
  const sellId: Hex = `0x${'71'.repeat(32)}`;
  const buyId: Hex = `0x${'72'.repeat(32)}`;
  const strayId: Hex = `0x${'73'.repeat(32)}`;
  const desk = `ladder:${marketId}`;
  const desired = {
    marketId,
    centerRateBps: 500n,
    referenceObservationId: 'hour:1',
    groupMode: 'shared-rung' as const,
    lower: [{ index: 0, rateBps: 400n, assets: 10n }],
    higher: [{ index: 0, rateBps: 600n, assets: 10n }],
  };
  const publicationOf = (
    status: 'reserved' | 'confirmed',
    groups: readonly { groupId: Hex; side: 'lower' | 'higher' }[],
  ) =>
    ownedPublication({
      status,
      quote: desired,
      groups: groups.map((group) => ({
        ...group,
        rungIndexes: [0],
        ticks: [group.side === 'lower' ? 4_520n : 4_400n],
      })),
    });
  const settled = publicationOf('confirmed', [
    { groupId: sellId, side: 'lower' },
    { groupId: buyId, side: 'higher' },
  ]);
  const accepted = (funded: readonly Hex[] = [sellId, buyId]) => ({
    [desk]: { ladder: { desired: [desired], funded } },
  });
  const active = (parameters: Parameters<typeof world>[0]) => {
    const reading = read(world({ book: { ok: true, value: [] }, ...parameters }));
    if (!reading.active?.ok) throw new Error('expected an active reading');
    return reading.active.value;
  };
  const capacityOf = (parameters: Parameters<typeof world>[0]) => {
    const reading = read(world({ book: { ok: true, value: [] }, ...parameters }));
    if (!reading.market?.ok) throw new Error('expected a market reading');
    return reading.market.value.higherRateCapacityAssets ?? 0n;
  };

  test('rests intact on its settled desire while every group it funded is live and untaken', () => {
    expect(
      active({ ownership: { ladderPublications: [settled], accepted: accepted() } }),
    ).toMatchObject({ retained: { quote: desired, intact: true } });
  });

  test('changes once a group it funded is taken, or retired beside an untouched one', () => {
    expect(
      active({
        ownership: { ladderPublications: [settled], accepted: accepted() },
        consumed: { [buyId]: 1n },
      }).retained,
    ).toEqual({ quote: desired, intact: false });
    const withoutBuy = publicationOf('confirmed', [{ groupId: sellId, side: 'lower' }]);
    expect(
      active({ ownership: { ladderPublications: [withoutBuy], accepted: accepted() } }).retained,
    ).toEqual({ quote: desired, intact: false });
  });

  test('changes while it holds a group its settled result did not fund', () => {
    const stray = publicationOf('confirmed', [{ groupId: strayId, side: 'higher' }]);
    expect(
      active({ ownership: { ladderPublications: [settled, stray], accepted: accepted() } })
        .retained,
    ).toEqual({ quote: desired, intact: false });
  });

  test('ignores a group whose cancellation landed', () => {
    const old = publicationOf('confirmed', [{ groupId: strayId, side: 'higher' }]);
    expect(
      active({
        ownership: {
          ladderPublications: [old, settled],
          ladderGroupStates: { [sellId]: 'live', [buyId]: 'live', [strayId]: 'cancelled' },
          accepted: accepted(),
        },
      }),
    ).toMatchObject({ retained: { intact: true } });
  });

  test('rests on an intentionally empty result only while it holds nothing', () => {
    expect(active({ ownership: { accepted: accepted([]) } })).toMatchObject({
      retained: { quote: desired, intact: true },
    });
    expect(
      active({ ownership: { ladderPublications: [settled], accepted: accepted([]) } }).retained,
    ).toEqual({ quote: desired, intact: false });
  });

  test('rests on nothing once every group its settled result funded is gone', () => {
    expect(active({ ownership: { accepted: accepted() } }).retained).toBeUndefined();
  });

  test('rests on a running operation’s target, whatever its groups’ states', () => {
    const running = publicationOf('reserved', [{ groupId: strayId, side: 'higher' }]);
    expect(
      active({
        ownership: {
          ladderPublications: [settled, running],
          ladderGroupStates: {
            [sellId]: 'withdrawing',
            [buyId]: 'withdrawing',
            [strayId]: 'pending',
          },
        },
      }),
    ).toEqual(expect.objectContaining({ retained: { quote: desired, intact: true } }));
  });

  test('reserves a group withdrawn outside an operation, and blocks a replacement', () => {
    const withdrawing = {
      ladderPublications: [settled],
      ladderGroupStates: { [sellId]: 'live', [buyId]: 'withdrawing' } as const,
      accepted: accepted(),
    };
    const groups = [buyGroup(buyId, { maxUnits: 10n, tick: 4_400n })];

    expect(active({ groups, ownership: withdrawing })).toMatchObject({
      withdrawing: true,
      retained: { intact: false },
    });
    expect(capacityOf({ groups, ownership: withdrawing })).toBe(
      capacityOf({ groups, ownership: { ladderPublications: [settled] } }) - 10n,
    );
  });

  test('sizes the same at every poll of an operation, before and after its cancellation lands', () => {
    const next: Hex = `0x${'74'.repeat(32)}`;
    const running = publicationOf('reserved', [{ groupId: next, side: 'higher' }]);
    const groups = [
      buyGroup(buyId, { maxUnits: 10n, tick: 4_400n }),
      buyGroup(next, { maxUnits: 10n, tick: 4_400n }),
    ];
    const at = (states: Record<Hex, 'live' | 'withdrawing' | 'cancelled' | 'pending'>) =>
      capacityOf({
        groups,
        ownership: { ladderPublications: [settled, running], ladderGroupStates: states },
      });
    const before = at({ [sellId]: 'live', [buyId]: 'live', [next]: 'pending' });

    expect(at({ [sellId]: 'withdrawing', [buyId]: 'withdrawing', [next]: 'pending' })).toBe(before);
    expect(at({ [sellId]: 'cancelled', [buyId]: 'cancelled', [next]: 'live' })).toBe(before);
  });
});

describe('a shared member’s live book', () => {
  test('joins its own sells to the shared buys', () => {
    const other: Hex = `0x${'12'.repeat(32)}`;
    const sellId: Hex = `0x${'81'.repeat(32)}`;
    const buyId: Hex = `0x${'82'.repeat(32)}`;
    const base = { centerRateBps: 500n, groupMode: 'shared-rung' as const };
    const shared = {
      intentId: 'ladder:desk#run.0',
      deskId: 'ladder:desk',
      status: 'confirmed' as const,
      components: {
        buys: {
          quotes: [
            { ...base, marketId, lower: [], higher: [{ index: 0, rateBps: 600n, assets: 10n }] },
            {
              ...base,
              marketId: other,
              lower: [],
              higher: [{ index: 0, rateBps: 610n, assets: 10n }],
            },
          ],
          funded: [
            {
              groupId: buyId,
              side: 'higher' as const,
              rungIndexes: [0],
              cap: 10n,
              offers: [
                { marketId, tick: 4_400n },
                { marketId: other, tick: 4_400n },
              ],
            },
          ],
        },
        [`sells:${marketId}`]: {
          quotes: [
            { ...base, marketId, lower: [{ index: 0, rateBps: 400n, assets: 5n }], higher: [] },
          ],
          funded: [
            {
              groupId: sellId,
              side: 'lower' as const,
              rungIndexes: [0],
              cap: 5n,
              offers: [{ marketId, tick: 4_520n }],
            },
          ],
        },
      },
    };
    const reading = ladderReading({
      world: world({ ownership: { ladderPublications: [shared] }, book: { ok: true, value: [] } }),
      exposure: { ok: false, errorName: 'UnknownError' },
      config,
      accounting,
      deskId: 'ladder:desk',
    });
    expect(reading.active).toMatchObject({
      ok: true,
      value: {
        quote: {
          marketId,
          lower: [{ index: 0, rateBps: 400n, assets: 5n }],
          higher: [{ index: 0, rateBps: 600n, assets: 10n }],
        },
      },
    });
  });
});
