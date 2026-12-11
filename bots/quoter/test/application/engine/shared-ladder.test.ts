import type { Hex } from 'viem';

import { describe, expect, test } from 'vitest';

import type { RetainedComponent } from '../../../src/application/engine/components';
import type { LiveView, Observed, Prepared } from '../../../src/application/engine/decision';
import type { LadderReading, ReferenceReading } from '../../../src/application/engine/readings';
import type {
  SharedLadderReading,
  SharedPrepareAnswer,
} from '../../../src/application/engine/shared-ladder';
import type { LadderConfig, LadderMarketState, LadderQuoteSet } from '../../../src/domain/ladder';

import { snapshotLadderCapacities } from '../../../src/application/engine/exposure';
import {
  assertOneCenterPerMember,
  carriedComponents,
  withdrawnComponents,
  decideSharedLadder,
  sharedLadderReading,
  sharedPrepareRequest,
  sharedReplacesFirst,
} from '../../../src/application/engine/shared-ladder';
import { validateLadderConfig } from '../../../src/domain/ladder';
import { ladderDesks } from '../../../src/domain/ladder-desk';
import { LadderAdapterError } from '../../../src/errors';
import { accounting, marketId, otherMarketId, world } from './world.fixtures';

const a: Hex = `0x${'a1'.repeat(32)}`;
const b: Hex = `0x${'b2'.repeat(32)}`;
const config = (marketId: Hex, overrides: Partial<LadderConfig> = {}) =>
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
    ...overrides,
  });
const configs = { [a]: config(a), [b]: config(b) };
const desk = ladderDesks(Object.values(configs))[0]!;

const capacities = (room: bigint, credit = 5n): LadderMarketState => ({
  lowerRateCapacityAssets: credit,
  higherRateCapacityAssets: room,
  targetMarketCapacityAssets: 1_000n,
  maximumTotalCapacityAssets: 1_000n,
  creditAssets: credit,
  minimumOfferUnits: 1n,
});
const member = (
  marketId: Hex,
  market: LadderMarketState | { failed: string } | 'halted' | 'matured' = capacities(100n),
): LadderReading => {
  const guard = {
    ok: true as const,
    value: { lossFactor: market === 'halted' ? 7n : 0n, acceptedLossFactor: 0n, defaulted: true },
  };
  if (market === 'halted') return { strategy: 'ladder', marketId, block: 100, guard };
  return {
    strategy: 'ladder',
    marketId,
    block: 100,
    guard,
    active: { ok: true, value: { consumption: [] } },
    market:
      market === 'matured'
        ? { ok: true, value: { ...capacities(100n), maturityTimestamp: 1n, observedTimestamp: 2n } }
        : 'failed' in market
          ? { ok: false, errorName: market.failed }
          : { ok: true, value: market },
  };
};

type Holdings = Extract<SharedLadderReading['holdings'], { ok: true }>['value'];
const reading = (
  members: Partial<Record<Hex, LadderReading>> = {},
  holdings: Partial<Holdings> = {},
  ownReadsFailed: SharedLadderReading['ownReadsFailed'] = {},
): SharedLadderReading => ({
  ownReadsFailed,
  deskId: desk.key,
  marketIds: desk.marketIds,
  block: 100,
  members: { [a]: members[a] ?? member(a), [b]: members[b] ?? member(b) },
  holdings: {
    ok: true,
    value: { retained: {}, held: {}, componentOf: {}, withdrawing: false, ...holdings },
  },
});
const reference = (rateBps = 500n): Observed<ReferenceReading> => ({
  status: 'ready',
  value: { ok: true, value: { mode: 'static', rateBps, observationId: 'static:hour:1' } },
});
const view = (live: readonly { id: string; groupId: Hex }[] = []): LiveView => ({
  live: live.map((group) => ({ id: group.id, detail: { groupId: group.groupId, buy: true } })),
});
const pending: Prepared<SharedPrepareAnswer> = { status: 'pending' };

const input = (parameters: {
  reading?: SharedLadderReading;
  references?: Partial<Record<Hex, Observed<ReferenceReading>>>;
  view?: LiveView;
  prepare?: Prepared<SharedPrepareAnswer>;
}) => ({
  desk,
  configs,
  reading: parameters.reading ?? reading(),
  references: { [a]: reference(), [b]: reference(), ...parameters.references } as Record<
    Hex,
    Observed<ReferenceReading>
  >,
  view: parameters.view ?? view(),
  prepare: parameters.prepare ?? pending,
});
const decide = (parameters: Parameters<typeof input>[0] = {}) =>
  decideSharedLadder(input(parameters));
const request = (parameters: Parameters<typeof input>[0] = {}) =>
  sharedPrepareRequest(input(parameters));

/** What the desk would publish from scratch: every component it asks to prepare. */
const fresh = (parameters: Parameters<typeof input>[0] = {}) => request(parameters)!.components;
const settled = (components: Readonly<Record<string, readonly LadderQuoteSet[]>>) =>
  Object.fromEntries(
    Object.entries(components).map(([componentId, quotes]): [string, RetainedComponent] => [
      componentId,
      { quotes, intact: true },
    ]),
  );
const sellsA = `sells:${a}`;
const sellsB = `sells:${b}`;

describe('a shared lend budget', () => {
  test('sizes one buy cap per rung for every member from the member with the least room', () => {
    const decided = decide({
      reading: reading({ [a]: member(a, capacities(30n)), [b]: member(b, capacities(100n)) }),
    });
    const { buys } = fresh({
      reading: reading({ [a]: member(a, capacities(30n)), [b]: member(b, capacities(100n)) }),
    });
    expect(buys!.map((quote) => quote.marketId)).toEqual([a, b]);
    expect(buys![0]!.higher.map((rung) => rung.assets)).toEqual(
      buys![1]!.higher.map((rung) => rung.assets),
    );
    expect(buys![0]!.higher.reduce((sum, rung) => sum + rung.assets, 0n)).toBe(30n);
    expect(decided.detail).toMatchObject({
      deskId: desk.key,
      marketIds: [a, b],
      bindingMarketId: a,
      bindingCapacityAssets: 30n,
    });
  });

  test('reports what each member read and derived, as an ordinary ladder reports its market', () => {
    const { memberFacts } = decide().detail;
    expect(Object.keys(memberFacts!)).toEqual([a, b]);
    expect(memberFacts![a]).toMatchObject({
      bounds: { minimumRateBps: 0n, maximumRateBps: 2_000n },
      referenceRateBps: 500n,
      targetRateBps: 500n,
      market: capacities(100n),
      diagnostics: { lower: { fundedRungs: 2 }, higher: { fundedRungs: 2 } },
    });
  });

  test('reports a member’s side no aligned tick encodes as withdrawn', () => {
    const empty = { ...capacities(100n), withdrawnSides: ['higher' as const] };
    expect(
      decide({ reading: reading({ [b]: member(b, empty) }) }).detail.memberWithdrawnSides,
    ).toEqual({
      [b]: ['higher'],
    });
  });

  test('reports a side its preparation withdrew, under that member', () => {
    const retained = settled(fresh());
    const decided = decide({
      reading: reading(
        {},
        {
          retained: { ...retained, [sellsA]: { quotes: retained[sellsA]!.quotes, intact: false } },
        },
      ),
      prepare: {
        status: 'ready',
        value: { ok: true, value: { preparedAtTimestamp: 1n, withdrawnSides: { [a]: ['lower'] } } },
      },
    });
    expect(decided.detail.memberWithdrawnSides).toEqual({ [a]: ['lower'] });
  });

  test('reports a lend-halted member’s halt under that member', () => {
    expect(decide({ reading: reading({ [b]: member(b, 'halted') }) }).detail.memberHalts).toEqual({
      [b]: expect.objectContaining({ lossFactor: 7n }),
    });
  });

  test('names a new binding member once fills move the least room', () => {
    expect(
      decide({
        reading: reading({ [a]: member(a, capacities(90n)), [b]: member(b, capacities(20n)) }),
      }).detail,
    ).toMatchObject({ bindingMarketId: b, bindingCapacityAssets: 20n });
  });

  test('caps the budget at the configured lend budget', () => {
    const { buys } = fresh();
    expect(buys![0]!.higher.reduce((sum, rung) => sum + rung.assets, 0n)).toBe(40n);
  });

  test('omits a rung for every member once one member cannot quote it in its bounds', () => {
    const narrow = { ...configs, [b]: config(b, { maximumRateBps: 650n }) };
    const { buys } = sharedPrepareRequest({ ...input({}), configs: narrow })!.components;
    expect(buys!.map((quote) => quote.higher.map((rung) => rung.index))).toEqual([[0], [0]]);
  });

  test('leaves a matured member and a lend-halted member out of the buys', () => {
    for (const out of ['matured', 'halted'] as const) {
      const { buys } = fresh({ reading: reading({ [b]: member(b, out) }) });
      expect(buys!.map((quote) => quote.marketId)).toEqual([a]);
    }
  });

  test('replaces before it redeems only while that retires a matured or lend-halted member’s group', () => {
    const groupId: Hex = `0x${'01'.repeat(32)}`;
    const groups = (...marketIds: Hex[]) => [{ groupId, marketIds }];
    const live = settled(fresh());
    for (const out of ['matured', 'halted'] as const) {
      const members = { [b]: member(b, out) };
      const replacesFirst = (parameters: Parameters<typeof input>[0]) =>
        sharedReplacesFirst(input(parameters));
      expect(
        replacesFirst({
          reading: reading(members, { retained: live, held: { buys: groups(a, b) } }),
        }),
      ).toBe(true);
      expect(replacesFirst({ reading: reading(members, { retained: live }) })).toBe(false);
      const recenter = {
        reading: reading(members, {
          retained: settled(fresh({ reading: reading(members) })),
          held: { buys: groups(a) },
        }),
        references: { [a]: reference(900n) },
      };
      expect(request(recenter)).toBeDefined();
      expect(replacesFirst(recenter)).toBe(false);
    }
    expect(sharedReplacesFirst(input({}))).toBe(false);
  });

  test('leaves a sell-only member out of the buys, still selling its credit', () => {
    const components = fresh({
      reading: reading({ [b]: member(b, { ...capacities(0n), sellOnly: true }) }),
    });
    expect(components.buys!.map((quote) => quote.marketId)).toEqual([a]);
    expect(components.buys![0]!.higher.reduce((sum, rung) => sum + rung.assets, 0n)).toBe(40n);
    expect(components[sellsB]![0]!.lower.reduce((sum, rung) => sum + rung.assets, 0n)).toBe(5n);
  });

  test('withdraws the buys on a failed member read, and reports the failure', () => {
    const decided = decide({
      reading: reading(
        { [b]: member(b, { failed: 'HttpRequestError' }) },
        { componentOf: { [`0x${'01'.repeat(32)}`]: 'buys', [`0x${'02'.repeat(32)}`]: sellsA } },
        { [b]: { errorName: 'HttpRequestError' } },
      ),
      view: view([
        { id: 'buy', groupId: `0x${'01'.repeat(32)}` },
        { id: 'sell-a', groupId: `0x${'02'.repeat(32)}` },
      ]),
    });
    expect(decided.act?.payload).toMatchObject({ cancel: ['buy'] });
    expect(decided.keep).toEqual(['sell-a']);
    expect(decided.detail).toMatchObject({ status: 'failed', stage: 'market-read' });
    expect(decided.act?.payload).toMatchObject({
      report: { status: 'failed', stage: 'market-read', failedMarketId: b },
    });
    expect(decided.detail).toMatchObject({ marketId: a, failedMarketId: b });
  });

  test('names a member only with the error of its own read, beside a desk-wide failure', () => {
    const both = decide({
      reading: reading(
        {
          [a]: member(a, { failed: 'DeskWideError' }),
          [b]: member(b, { failed: 'DeskWideError' }),
        },
        {},
        { [b]: { errorName: 'PositionReadError' } },
      ),
      view: view([{ id: 'any', groupId: `0x${'0c'.repeat(32)}` }]),
    });
    expect(both.detail).toMatchObject({
      stage: 'market-read',
      errorName: 'PositionReadError',
      failedMarketId: b,
    });
  });

  test('names no member for a failure every member shares', () => {
    const deskWide = decide({
      reading: reading({
        [a]: member(a, { failed: 'LadderAdapterError' }),
        [b]: member(b, { failed: 'LadderAdapterError' }),
      }),
      view: view([{ id: 'any', groupId: `0x${'0b'.repeat(32)}` }]),
    });
    expect(deskWide.detail).toMatchObject({ status: 'failed', stage: 'market-read' });
    expect(deskWide.detail).not.toHaveProperty('failedMarketId');
    expect(deskWide.act?.payload).not.toHaveProperty('report.failedMarketId');
  });

  test('withdraws the buys and that member’s sells when its live book cannot be read', () => {
    const unread: LadderReading = {
      ...member(b),
      active: { ok: false, errorName: 'LadderAdapterError' },
    };
    const decided = decide({
      reading: {
        ...reading({ [b]: unread }),
        holdings: { ok: false, errorName: 'LadderAdapterError' },
      },
      view: view([{ id: 'any', groupId: `0x${'08'.repeat(32)}` }]),
    });
    expect(decided.halt).toBeUndefined();
    expect(decided.act?.payload).toMatchObject({ cancel: ['any'] });
    expect(decided.detail).toMatchObject({ status: 'failed', stage: 'market-read' });
  });

  test('waits for a member reference not yet read, and halts on a failed one', () => {
    expect(decide({ references: { [b]: { status: 'unobserved' } } }).act).toBeUndefined();
    const halted = decide({
      references: { [b]: { status: 'failed', failure: { code: 'stale' } } },
    });
    expect(halted.halt).toBe('reference-read-failed');
    expect(halted.detail).toMatchObject({ marketId: a, failedMarketId: b });
  });
});

describe('replacing a shared desk by components', () => {
  const before = fresh({ reading: reading({}, {}) });
  const resting = (overrides: Partial<Record<string, RetainedComponent>> = {}) =>
    ({ ...settled(before), ...overrides }) as Record<string, RetainedComponent>;
  const changedBy = (members: Partial<Record<Hex, LadderReading>>, retained = resting()) =>
    Object.keys(request({ reading: reading(members, { retained }) })?.components ?? {}).toSorted();

  test('rests while every component is intact and desired as it is', () => {
    expect(request({ reading: reading({}, { retained: resting() }) })).toBeUndefined();
    expect(decide({ reading: reading({}, { retained: resting() }) }).detail).toMatchObject({
      action: 'rest',
    });
  });

  test('replaces only a member’s sells after a sell fill', () => {
    expect(
      changedBy({}, resting({ [sellsA]: { quotes: before[sellsA]!, intact: false } })),
    ).toEqual([sellsA]);
  });

  test('replaces the buys and that member’s sells after a buy fill grows its credit', () => {
    expect(
      changedBy(
        { [a]: member(a, capacities(100n, 8n)) },
        resting({ buys: { quotes: before.buys!, intact: false } }),
      ),
    ).toEqual(['buys', sellsA]);
  });

  test('replaces the buys and that member’s sells when one member recenters', () => {
    expect(
      Object.keys(
        request({
          reading: reading({}, { retained: resting() }),
          references: { [a]: reference(600n) },
        })!.components,
      ).toSorted(),
    ).toEqual(['buys', sellsA]);
  });

  test('replaces only the buys when inventory skew moves', () => {
    const skewed = { ...configs, [a]: config(a, { inventorySkew: { unitsPerStep: 1n } }) };
    const base = sharedPrepareRequest({ ...input({}), configs: skewed })!.components;
    const retained = settled(base);
    const moved = sharedPrepareRequest({
      ...input({
        reading: reading(
          { [a]: member(a, { ...capacities(100n), creditAssets: 2n }) },
          { retained },
        ),
      }),
      configs: skewed,
    })!.components;
    expect(Object.keys(moved)).toEqual(['buys']);
  });

  test('resizes the buys when a fully filled rung retired beside an untouched one', () => {
    expect(changedBy({}, resting({ buys: { quotes: before.buys!, intact: false } }))).toEqual([
      'buys',
    ]);
  });

  test('republishes only the components whose groups a failed publication left gone', () => {
    const retained = resting();
    delete retained[sellsB];
    const decided = decide({
      reading: reading({}, { retained, componentOf: { [`0x${'03'.repeat(32)}`]: 'buys' } }),
      view: view([{ id: 'buy', groupId: `0x${'03'.repeat(32)}` }]),
    });
    expect(Object.keys(request({ reading: reading({}, { retained }) })!.components)).toEqual([
      sellsB,
    ]);
    expect(decided.keep).toEqual(['buy']);
  });

  test('starts nothing while a group is withdrawn outside an operation', () => {
    const blocked = {
      retained: resting({ [sellsA]: { quotes: before[sellsA]!, intact: false } }),
      withdrawing: true,
    };
    expect(request({ reading: reading({}, blocked) })).toBeUndefined();
    expect(decide({ reading: reading({}, blocked) }).detail).toMatchObject({
      action: 'withdrawing',
    });
  });

  test('keeps every live group affirmed while a replacement is only proposed', () => {
    const decided = decide({
      reading: reading(
        {},
        {
          retained: resting({ [sellsA]: { quotes: before[sellsA]!, intact: false } }),
          componentOf: { [`0x${'04'.repeat(32)}`]: sellsA, [`0x${'05'.repeat(32)}`]: 'buys' },
        },
      ),
      view: view([
        { id: 'sell-a', groupId: `0x${'04'.repeat(32)}` },
        { id: 'buy', groupId: `0x${'05'.repeat(32)}` },
      ]),
    });
    expect(decided.keep).toEqual(['sell-a', 'buy']);
    expect(decided.act).toBeUndefined();
  });

  test('replaces with the changed components only, cancelling just their groups', () => {
    const decided = decide({
      reading: reading(
        {},
        {
          retained: resting({ [sellsA]: { quotes: before[sellsA]!, intact: false } }),
          componentOf: { [`0x${'04'.repeat(32)}`]: sellsA, [`0x${'05'.repeat(32)}`]: 'buys' },
        },
      ),
      view: view([
        { id: 'sell-a', groupId: `0x${'04'.repeat(32)}` },
        { id: 'buy', groupId: `0x${'05'.repeat(32)}` },
      ]),
      prepare: {
        status: 'ready',
        value: {
          ok: true,
          value: { preparedAtTimestamp: 1n, publication: { components: {}, witness: [] } },
        },
      },
    });
    expect(decided.act?.payload).toMatchObject({
      cancel: ['sell-a'],
      report: { bindingMarketId: expect.any(String) },
    });
    expect(Object.keys((decided.act!.payload as { target: object }).target)).toEqual([sellsA]);
  });

  test('accepts a fully clipped result with nothing live, and rests on it after', () => {
    const decided = decide({
      reading: reading(
        {},
        { retained: resting({ [sellsA]: { quotes: before[sellsA]!, intact: false } }) },
      ),
      prepare: { status: 'ready', value: { ok: true, value: { preparedAtTimestamp: 1n } } },
    });
    expect(decided.accept).toEqual({ [sellsA]: { desired: before[sellsA], funded: [] } });
    expect(request({ reading: reading({}, { retained: resting() }) })).toBeUndefined();
  });
});

describe('an operation in flight', () => {
  const target = fresh();
  const exposed: Hex = `0x${'06'.repeat(32)}`;
  const pendingGroup: Hex = `0x${'07'.repeat(32)}`;
  const running = {
    retained: settled(target),
    componentOf: { [exposed]: 'buys', [pendingGroup]: sellsA },
  };

  test('rests on its target once its ratification exposed the new buys', () => {
    const decided = decide({
      reading: reading({}, running),
      view: view([{ id: 'new-buy', groupId: exposed }]),
    });
    expect(request({ reading: reading({}, running) })).toBeUndefined();
    expect(decided).toMatchObject({ keep: ['new-buy'], steady: true });
  });

  test('retires the exposed buys of a moved target, never a pending group', () => {
    const moved = decide({
      reading: reading({}, running),
      references: { [a]: reference(600n) },
      view: view([{ id: 'new-buy', groupId: exposed }]),
      prepare: {
        status: 'ready',
        value: {
          ok: true,
          value: { preparedAtTimestamp: 1n, publication: { components: {}, witness: [] } },
        },
      },
    });
    expect(moved.act?.payload).toMatchObject({ cancel: ['new-buy'] });
  });
});

describe('a successor to a running operation', () => {
  const target = fresh();

  test('carries every component the running tree publishes beside every changed one', () => {
    const changed = { [sellsA]: target[sellsA]! };
    expect(
      Object.keys(carriedComponents({ changed, desired: target, running: target })).toSorted(),
    ).toEqual(Object.keys(target).toSorted());
    expect(carriedComponents({ changed: {}, desired: target, running: target })).toEqual({});
    expect(carriedComponents({ changed, desired: target })).toEqual(changed);
  });

  test('retires every component the running tree publishes when a member read fails', () => {
    const sellA: Hex = `0x${'09'.repeat(32)}`;
    const buy: Hex = `0x${'0a'.repeat(32)}`;
    const failing = decide({
      reading: reading(
        { [b]: member(b, { failed: 'HttpRequestError' }) },
        {
          retained: settled(target),
          running: target,
          componentOf: { [sellA]: sellsA, [buy]: 'buys' },
        },
      ),
      view: view([
        { id: 'sell-a', groupId: sellA },
        { id: 'buy', groupId: buy },
      ]),
    });
    expect(failing.act?.payload).toMatchObject({ cancel: ['sell-a', 'buy'] });
    expect(failing.keep).toEqual([]);
    expect(withdrawnComponents(['buys'], target).toSorted()).toEqual(
      Object.keys(target).toSorted(),
    );
    expect(withdrawnComponents(['buys'], undefined)).toEqual(['buys']);
  });

  test('supersedes with a cancel carrying the target when nothing is left to publish', () => {
    const emptied = decide({
      reading: reading(
        { [a]: member(a, capacities(0n, 0n)), [b]: member(b, capacities(0n, 0n)) },
        { retained: settled(target), running: target },
      ),
    });
    expect(emptied.accept).toBeUndefined();
    expect(emptied.act).toMatchObject({ kind: 'cancel', payload: { cancel: [] } });
    expect(Object.keys((emptied.act!.payload as { target: object }).target).toSorted()).toEqual(
      Object.keys(target).toSorted(),
    );
  });
});

describe('one center per member', () => {
  const quote = (marketId: Hex, centerRateBps: bigint): LadderQuoteSet => ({
    marketId,
    centerRateBps,
    groupMode: 'shared-rung',
    lower: [],
    higher: [],
  });

  test('refuses a book that would price a member at two centers', () => {
    expect(() =>
      assertOneCenterPerMember({
        buys: [quote(a, 500n), quote(b, 500n)],
        [sellsA]: [quote(a, 600n)],
      }),
    ).toThrow(expect.objectContaining({ operation: 'shared-group-reconciliation' }));
    expect(() =>
      assertOneCenterPerMember({ buys: [quote(a, 500n)], [sellsA]: [quote(a, 500n)] }),
    ).not.toThrow();
  });

  test('retires every component pricing a recentered member, so old and new centers never rest together', () => {
    const before = fresh();
    const recentered = request({
      reading: reading({}, { retained: settled(before) }),
      references: { [a]: reference(600n) },
    })!.components;
    expect(recentered.buys!.find((item) => item.marketId === a)!.centerRateBps).toBe(
      recentered[sellsA]![0]!.centerRateBps,
    );
    expect(recentered.buys!.find((item) => item.marketId === b)!.centerRateBps).toBe(
      before[sellsB]![0]!.centerRateBps,
    );
  });

  test.each([
    ['buys below the offer floor', { emptied: 'buys', recentered: sellsA, market: capacities(0n) }],
    [
      'sells with nothing to sell',
      { emptied: sellsA, recentered: 'buys', market: capacities(100n, 0n) },
    ],
  ])(
    'recenters a member beside an accepted empty component, %s',
    (_, { emptied, recentered, market }) => {
      const before = fresh();
      const accepted = {
        ...settled(before),
        [emptied]: {
          quotes: before[emptied]!.map((quote) => ({ ...quote, lower: [], higher: [] })),
          intact: true,
        },
      };
      const moved = {
        reading: reading(
          { [a]: member(a, market), [b]: member(b, market) },
          { retained: accepted },
        ),
        references: { [a]: reference(600n) },
      };
      expect(decide(moved).detail).not.toMatchObject({ status: 'halted' });
      expect(Object.keys(request(moved)!.components)).toContain(recentered);
    },
  );

  test.each([
    ['buys below the offer floor', { emptied: 'buys', recentered: sellsA, market: capacities(0n) }],
    [
      'sells with nothing to sell',
      { emptied: sellsA, recentered: 'buys', market: capacities(100n, 0n) },
    ],
  ])(
    'keeps a recentered member inside its tolerance beside an accepted empty component, %s',
    (_, { emptied, recentered, market }) => {
      const before = fresh();
      const empty = {
        quotes: before[emptied]!.map((quote) => ({ ...quote, lower: [], higher: [] })),
        intact: true,
      };
      const members = { [a]: member(a, market), [b]: member(b, market) };
      const moved = request({
        reading: reading(members, { retained: { ...settled(before), [emptied]: empty } }),
        references: { [a]: reference(600n) },
      })!.components;
      const accepted = { ...settled({ ...before, ...moved }), [emptied]: empty };
      expect(
        request({
          reading: reading(members, { retained: accepted }),
          references: { [a]: reference(605n) },
        }),
      ).toBeUndefined();
      expect(recentered in moved).toBe(true);
    },
  );

  test('keeps a member’s center inside its tolerance', () => {
    const before = fresh();
    expect(
      request({
        reading: reading({}, { retained: settled(before) }),
        references: { [a]: reference(505n) },
      }),
    ).toBeUndefined();
  });
});

describe('the exposure guarantee of a shared lend budget', () => {
  /** A deterministic sequence, so a failing case replays. */
  const random = (seed: number) => {
    let state = seed;
    return (below: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return BigInt(state % below);
    };
  };

  test('fits cash, total, and every posting member’s cap, at one cap per rung across members', () => {
    const next = random(7);
    let publishing = 0;
    for (let run = 0; run < 300; run += 1) {
      const targets = { [a]: 20n + next(200), [b]: 20n + next(200) };
      const maximumTotal = (targets[a]! > targets[b]! ? targets[a]! : targets[b]!) + next(200);
      const memberConfigs = {
        [a]: config(a, {
          targetMarketExposureAssets: targets[a]!,
          maximumTotalExposureAssets: maximumTotal,
        }),
        [b]: config(b, {
          targetMarketExposureAssets: targets[b]!,
          maximumTotalExposureAssets: maximumTotal,
        }),
      };
      const credit = { [a]: next(60), [b]: next(60) };
      const reservations = Array.from({ length: Number(next(4)) }, (_, index) => {
        const where = next(3);
        const groupId: Hex = `0x${(index + 10).toString(16).padStart(64, '0')}`;
        return {
          groupId,
          marketIds: where === 0n ? [a] : where === 1n ? [b] : [a, b],
          state: 'indexed-live' as const,
          remainingAssets: next(40),
          remainingCashAssets: next(40),
        };
      });
      const owned = reservations.filter(() => next(2) === 0n).map((group) => group.groupId);
      const snapshot = {
        blockNumber: 1n,
        timestamp: 1n,
        cashBalance: next(300),
        allowance: next(300),
        positions: [a, b].map((marketId) => ({
          marketId,
          credit: credit[marketId]!,
          debt: 0n,
          lossFactor: 0n,
        })),
        groups: reservations,
      };
      const market = (marketId: Hex): LadderMarketState => ({
        ...snapshotLadderCapacities(snapshot, {
          marketId,
          adapterError: LadderAdapterError,
          excludedGroupIds: new Set(owned),
          targetMarketExposureAssets: targets[marketId]!,
          maximumTotalExposureAssets: maximumTotal,
        }),
        minimumOfferUnits: 1n,
      });
      const prepared = sharedPrepareRequest({
        ...input({ reading: reading({ [a]: member(a, market(a)), [b]: member(b, market(b)) }) }),
        configs: memberConfigs,
      });
      const quotes = prepared?.components.buys ?? [];
      const published = quotes[0]?.higher.reduce((sum, rung) => sum + rung.assets, 0n) ?? 0n;
      for (const quote of quotes)
        expect(quote.higher).toEqual(
          quotes[0]!.higher.map((rung) =>
            expect.objectContaining({ index: rung.index, assets: rung.assets }),
          ),
        );
      const kept = reservations.filter((group) => !owned.includes(group.groupId));
      const reserved = kept.reduce((sum, group) => sum + group.remainingAssets, 0n);
      const reservedCash = kept.reduce((sum, group) => sum + group.remainingCashAssets, 0n);
      const spendable =
        snapshot.cashBalance < snapshot.allowance ? snapshot.cashBalance : snapshot.allowance;
      if (published === 0n) continue;
      publishing += 1;
      expect(reservedCash + published).toBeLessThanOrEqual(spendable);
      expect(credit[a]! + credit[b]! + reserved + published).toBeLessThanOrEqual(maximumTotal);
      for (const marketId of [a, b]) {
        const there = kept
          .filter((group) => group.marketIds.includes(marketId))
          .reduce((sum, group) => sum + group.remainingAssets, 0n);
        expect(credit[marketId]! + there + published).toBeLessThanOrEqual(targets[marketId]!);
      }
    }
    expect(publishing).toBeGreaterThan(100);
  });
});

describe('which member a read failure belongs to', () => {
  const members = [config(marketId), config(otherMarketId)];
  const desk = ladderDesks(members)[0]!;
  const configsOf = Object.fromEntries(members.map((item) => [item.marketId, item]));
  const failed = { ok: false as const, errorName: 'HttpRequestError' };
  const owned = (parameters: Parameters<typeof world>[0]) =>
    Object.keys(
      sharedLadderReading(world(parameters), desk, { configs: configsOf, accounting })
        .ownReadsFailed,
    );

  test('is the member whose own position or book read failed', () => {
    const base = world();
    expect(owned({ positions: { ...base.positions, [otherMarketId]: failed } })).toEqual([
      otherMarketId,
    ]);
    expect(
      owned({ books: { [marketId]: { ok: true, value: [] }, [otherMarketId]: failed } }),
    ).toEqual([otherMarketId]);
  });

  test('is no member for a read the whole desk shares', () => {
    expect(owned({ cash: failed })).toEqual([]);
    expect(
      sharedLadderReading({ ...world(), groups: failed }, desk, { configs: configsOf, accounting })
        .ownReadsFailed,
    ).toEqual({});
  });
});
