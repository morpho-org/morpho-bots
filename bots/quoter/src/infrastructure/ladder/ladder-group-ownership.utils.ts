import type { Hex } from 'viem';

import type { LadderQuoteSet } from '../../domain/ladder';

/** Relationship between one protocol group, the quote-set rungs it caps, and its signed offers. */
export type LadderGroupReference = {
  groupId: Hex;
  side: 'lower' | 'higher';
  rungIndexes: readonly number[];
  /** Exact tick of every offer the group was signed with, which a rung's `rateBps` cannot recover. */
  ticks: readonly bigint[];
};

/** One group a component created: its rungs, the units cap its offers share, and every offer. */
type FundedGroup = Readonly<{
  groupId: Hex;
  side: 'lower' | 'higher';
  rungIndexes: readonly number[];
  cap: bigint;
  offers: readonly Readonly<{ marketId: Hex; tick: bigint }>[];
}>;

/** One component as the publication that created it recorded it. */
export type ComponentRecord = Readonly<{
  /**
   * The quote each market it prices desired, whose center is that market's; a rung no group funded
   * was omitted at preparation.
   */
  quotes: readonly LadderQuoteSet[];
  funded: readonly FundedGroup[];
}>;

/** What an operation wants live: each component's desired quote per market it prices. */
export type ComponentTarget = Readonly<Record<string, readonly LadderQuoteSet[]>>;

/**
 * A component's last settled result: what it desired, and the groups it funded for that, none when
 * the result was intentionally empty.
 */
export type AcceptedComponent = Readonly<{
  desired: readonly LadderQuoteSet[];
  funded: readonly Hex[];
}>;

/**
 * Where a ladder group stands for its desk, from the kernel: `pending` until it leaves the process,
 * `live` while exposed or live, `withdrawing` while a neutralizer or compensation has not landed,
 * and `cancelled` once its cancellation landed, before that is final.
 */
export type LadderGroupState = 'pending' | 'live' | 'withdrawing' | 'cancelled';

/** The one component of an ordinary ladder, which holds both of its sides. */
export const LADDER_COMPONENT = 'ladder';

/** What one ladder replacement publishes, by the desk that published it and by component. */
export type LadderPublication = Readonly<{
  intentId: string;
  /** The desk's controller key. */
  deskId: string;
  components: Readonly<Record<string, ComponentRecord>>;
}>;

/** A publication kept while any of its groups may still be live. */
export type OwnedLadderPublication = LadderPublication &
  Readonly<{ status: 'reserved' | 'confirmed' }>;

/** One group a publication funded, with the desk, component and publication that funded it. */
type DurableLadderGroup = FundedGroup &
  Readonly<{
    deskId: string;
    componentId: string;
    intentId: string;
    status: OwnedLadderPublication['status'];
  }>;

/**
 * A one-market ladder's publication: a single {@link LADDER_COMPONENT} whose groups' caps are the
 * sum of the rungs each one caps.
 * @param parameters - The publishing intent, its desk, the desired quote, and its groups.
 * @returns The publication record.
 */
export const ladderPublicationOf = (parameters: {
  intentId: string;
  deskId: string;
  quote: LadderQuoteSet;
  groups: readonly LadderGroupReference[];
}): LadderPublication => {
  const { quote } = parameters;
  const funded = parameters.groups.map(({ groupId, side, rungIndexes, ticks }) => {
    const indexes = new Set(rungIndexes);
    return {
      groupId,
      side,
      rungIndexes,
      cap: quote[side]
        .filter((rung) => indexes.has(rung.index))
        .reduce((sum, rung) => sum + rung.assets, 0n),
      offers: ticks.map((tick) => ({ marketId: quote.marketId, tick })),
    };
  });
  return {
    intentId: parameters.intentId,
    deskId: parameters.deskId,
    components: { [LADDER_COMPONENT]: { quotes: [quote], funded } },
  };
};

/**
 * Every group the publications funded, once per publication that names it: the one derivation
 * consumption reads, reservations, owned ids and the complete book all take their groups from.
 * @param publications - The owned publications.
 * @returns Each funded group with its desk, component and publication.
 */
export const durableLadderGroups = (
  publications: readonly OwnedLadderPublication[],
): DurableLadderGroup[] =>
  publications.flatMap(({ intentId, deskId, status, components }) =>
    Object.entries(components).flatMap(([componentId, component]) =>
      component.funded.map((group) => ({ ...group, deskId, componentId, intentId, status })),
    ),
  );

/**
 * Whether a group has an offer in a market.
 * @param group - A funded group.
 * @param marketId - The market.
 * @returns `true` when any of its offers is in `marketId`.
 */
export const fundsMarket = (group: FundedGroup, marketId: Hex) =>
  group.offers.some((offer) => offer.marketId === marketId);
