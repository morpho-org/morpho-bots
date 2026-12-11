import type { Hex } from 'viem';

import { describe, expect, test } from 'vitest';

import type { OwnedLadderPublication } from '../../../src/infrastructure/ladder/ladder-group-ownership.utils';

import { deskHoldings, retainedComponent } from '../../../src/application/engine/components';
import { groupStates } from '../../infrastructure/ladder/ladder-publication.fixtures';
import { marketId, otherMarketId, world } from './world.fixtures';

const desk = 'ladder:shared';
const quote = (market: Hex) => ({
  marketId: market,
  centerRateBps: 500n,
  groupMode: 'shared-rung' as const,
  lower: [],
  higher: [{ index: 0, rateBps: 600n, assets: 10n }],
});
const buyGroup: Hex = `0x${'0b'.repeat(32)}`;
const sellGroup: Hex = `0x${'0c'.repeat(32)}`;
const publication = (
  status: OwnedLadderPublication['status'],
  components: OwnedLadderPublication['components'],
): OwnedLadderPublication => ({
  intentId: `${desk}#run.${status}`,
  deskId: desk,
  status,
  components,
});
const buys = publication('confirmed', {
  buys: {
    quotes: [quote(marketId), quote(otherMarketId)],
    funded: [
      {
        groupId: buyGroup,
        side: 'higher',
        rungIndexes: [0],
        cap: 10n,
        offers: [
          { marketId, tick: 4_400n },
          { marketId: otherMarketId, tick: 4_400n },
        ],
      },
    ],
  },
});
const sells = publication('reserved', {
  [`sells:${marketId}`]: {
    quotes: [{ ...quote(marketId), higher: [], lower: [{ index: 0, rateBps: 400n, assets: 5n }] }],
    funded: [
      {
        groupId: sellGroup,
        side: 'lower',
        rungIndexes: [0],
        cap: 5n,
        offers: [{ marketId, tick: 4_520n }],
      },
    ],
  },
});

describe('the components of a shared desk', () => {
  test('rest each on the running operation’s record, or on what last settled', () => {
    const ownership = world({
      ownership: {
        ladderPublications: [buys, sells],
        ladderGroupStates: groupStates([buys, sells]),
        accepted: {
          [desk]: { buys: { desired: buys.components.buys!.quotes, funded: [buyGroup] } },
        },
      },
    }).ownership;
    const holdings = deskHoldings(ownership, desk);
    const consumed = { [buyGroup]: 0n, [sellGroup]: 0n };

    expect(
      retainedComponent(holdings, ownership, { componentId: `sells:${marketId}`, consumed }),
    ).toEqual({
      quotes: sells.components[`sells:${marketId}`]!.quotes,
      intact: true,
    });
    expect(retainedComponent(holdings, ownership, { componentId: 'buys', consumed })).toEqual({
      quotes: buys.components.buys!.quotes,
      intact: true,
    });
    expect(
      retainedComponent(holdings, ownership, {
        componentId: 'buys',
        consumed: { ...consumed, [buyGroup]: 1n },
      }),
    ).toEqual({
      quotes: buys.components.buys!.quotes,
      intact: false,
    });
  });
});
