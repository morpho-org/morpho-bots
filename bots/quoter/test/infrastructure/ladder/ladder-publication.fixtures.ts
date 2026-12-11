import type { Hex } from 'viem';

import type { LadderQuoteSet } from '../../../src/domain/ladder';
import type {
  LadderGroupReference,
  LadderGroupState,
  OwnedLadderPublication,
} from '../../../src/infrastructure/ladder/ladder-group-ownership.utils';

import { marketKey } from '../../../src/application/engine/readings';
import {
  durableLadderGroups,
  ladderPublicationOf,
} from '../../../src/infrastructure/ladder/ladder-group-ownership.utils';

let published = 0;

/** A one-market ladder's publication, owned by its market's ladder key, as the kernel holds it. */
export const ownedPublication = (parameters: {
  status: OwnedLadderPublication['status'];
  quote: LadderQuoteSet;
  groups: readonly LadderGroupReference[];
  intentId?: string;
}): OwnedLadderPublication => {
  const deskId = marketKey('ladder', parameters.quote.marketId);
  return {
    ...ladderPublicationOf({
      intentId: parameters.intentId ?? `${deskId}:fixture:${published++}`,
      deskId,
      quote: parameters.quote,
      groups: parameters.groups,
    }),
    status: parameters.status,
  };
};

/** Every group the publications name, in one state: what the kernel holds for a settled book. */
export const groupStates = (
  publications: readonly OwnedLadderPublication[],
  state: LadderGroupState = 'live',
): Record<Hex, LadderGroupState> =>
  Object.fromEntries(durableLadderGroups(publications).map((group) => [group.groupId, state]));
