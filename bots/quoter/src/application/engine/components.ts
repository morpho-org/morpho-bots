import type { Hex } from 'viem';

import type { LadderQuoteSet } from '../../domain/ladder';
import type { WorldOwnership } from './world';

import { LadderAdapterError } from '../../errors';
import { durableLadderGroups } from '../../infrastructure/ladder/ladder-group-ownership.utils';

/**
 * The groups a ladder desk holds, each with its state and component, and the publication of the
 * operation it runs, if any. A group whose cancellation landed is no longer held.
 * @param ownership - The maker's holdings.
 * @param deskId - The desk's controller key.
 * @returns The desk's publications, held groups, and running publication.
 * @throws `LadderAdapterError` `group-ownership-state` for a group without a state.
 */
export const deskHoldings = (ownership: WorldOwnership, deskId: string) => {
  const publications = ownership.ladderPublications.filter(
    (publication) => publication.deskId === deskId,
  );
  const groups = durableLadderGroups(publications).map((group) => {
    const state = ownership.ladderGroupStates[group.groupId];
    if (state === undefined) throw new LadderAdapterError('group-ownership-state');
    return { ...group, state };
  });
  const running = publications.findLast((publication) => publication.status === 'reserved');
  return {
    deskId,
    publications,
    held: groups.filter((group) => group.state !== 'cancelled'),
    running,
    /** A group withdrawn while no operation runs: nothing new may start until it resolves. */
    withdrawing: running === undefined && groups.some((group) => group.state === 'withdrawing'),
  };
};

type DeskHoldings = ReturnType<typeof deskHoldings>;

/** What a component rests on: the quotes it desired per market, and whether it is still whole. */
export type RetainedComponent = Readonly<{ quotes: readonly LadderQuoteSet[]; intact: boolean }>;

/**
 * What one component rests on: the running operation's record of it, else its last settled result
 * while a group that result funded is still held, or it funded none. It is `intact` while every
 * funded group is live and untaken and the component holds no other group.
 * @param holdings - The desk's holdings.
 * @param ownership - The maker's holdings, for the desk's accepted results.
 * @returns What the component rests on, or nothing.
 * @throws `LadderAdapterError` `group-consumption-read` for a funded group whose consumption was not
 * read.
 * @remarks Consumption must come from the reading's block.
 */
export const retainedComponent = (
  holdings: DeskHoldings,
  ownership: WorldOwnership,
  { componentId, consumed }: { componentId: string; consumed: Readonly<Record<string, bigint>> },
): RetainedComponent | undefined => {
  const running = holdings.running?.components[componentId];
  if (running) return { quotes: running.quotes, intact: true };
  const accepted = ownership.accepted[holdings.deskId]?.[componentId];
  if (!accepted) return undefined;
  const held = holdings.held.filter((group) => group.componentId === componentId);
  const heldIds = new Set(held.map((group) => group.groupId));
  if (accepted.funded.length > 0 && !accepted.funded.some((id) => heldIds.has(id)))
    return undefined;
  const funded = new Set(accepted.funded);
  const untaken = (groupId: Hex) => {
    if (!Object.hasOwn(consumed, groupId)) throw new LadderAdapterError('group-consumption-read');
    return consumed[groupId] === 0n;
  };
  const intact =
    held.every((group) => funded.has(group.groupId)) &&
    accepted.funded.every(
      (id) => held.some((group) => group.groupId === id && group.state === 'live') && untaken(id),
    );
  return { quotes: accepted.desired, intact };
};
