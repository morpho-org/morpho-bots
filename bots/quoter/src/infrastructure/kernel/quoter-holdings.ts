import type { Entry, KernelState } from '@repo/kernel';
import type { Hex } from 'viem';

import { MarketUtils } from '@morpho-org/midnight-sdk';
import { midnightCommitmentId } from '@repo/validators';

import type { LiveView } from '../../application/engine/decision';
import type { HeldBuyGroup, WorldOwnership } from '../../application/engine/world';
import type { BootstrapOffer } from '../../domain/position-bootstrap';
import type { KernelGroup } from '../../kernel';
import type { LadderGroupState, LadderPublication } from '../ladder/ladder-group-ownership.utils';

import { durableLadderGroups } from '../ladder/ladder-group-ownership.utils';
import { type GroupCache, kernelGroups, liveMarketOf, retainGroups } from './quoter-ownership';

/**
 * What one submitted replacement publishes, kept beside its act so a group's quote and offer intent
 * outlive the plan: the kernel's witness holds the offers, never the quote they were cut from.
 */
export type Publication =
  | (Readonly<{ workflow: 'ladder' }> & LadderPublication)
  | Readonly<{
      workflow: 'bootstrap';
      intentId: string;
      groupId: Hex;
      offer: BootstrapOffer & { tick?: bigint; continuousFeeCap?: bigint };
    }>;

/** What the maker holds now: read by every readiness check and offer invalidation. */
export type QuoterOwnership = Readonly<{
  /** The maker's holdings now, from the kernel's state and this run's publications. */
  current: () => WorldOwnership;
  /** Configured V0 groups, every group the kernel holds, retired ones too, and every publication's. */
  ownedGroupIds: () => readonly Hex[];
  /** Groups the kernel is withdrawing or has retired, whose offers a lagging index may still list. */
  withdrawnGroupIds: () => readonly Hex[];
}>;

/** What ownership reads of the kernel's state, so the ledgers on disk can stand in for it. */
type OwnedState = Readonly<{
  entries: Readonly<
    Record<
      string,
      Pick<Entry, 'spec' | 'state' | 'intentId' | 'origin' | 'compensate' | 'neutralizedAt'>
    >
  >;
  plans: KernelState['plans'];
}>;

const lower = (groupId: string) => groupId.toLowerCase() as Hex;

const groupsOf = (state: OwnedState | undefined, cache: GroupCache) => {
  const entries = state?.entries ?? {};
  retainGroups(cache, entries);
  return kernelGroups(Object.values(entries), cache);
};

const heldOf = (groups: readonly KernelGroup[]): HeldBuyGroup[] =>
  groups.flatMap((group) => {
    const buys = group.offers.filter((offer) => offer.buy);
    const first = buys[0];
    if (group.state === 'retired' || first === undefined) return [];
    const marketIds = [...new Set(buys.map((offer) => lower(MarketUtils.toId(offer.market))))];
    const cap =
      first.maxUnits === 0n
        ? { kind: 'assets' as const, maximum: first.maxAssets }
        : { kind: 'units' as const, maximum: first.maxUnits };
    return [{ groupId: group.groupId, marketIds, cap }];
  });

/** A cash-capped buy stays takeable for fills that round to zero assets, so only units retire. */
const retiredUnitsCapped = (group: KernelGroup) => {
  const buys = group.offers.filter((offer) => offer.buy);
  return (
    group.state === 'retired' && buys.length > 0 && buys.every((offer) => offer.maxUnits !== 0n)
  );
};

/** A kept group's state; a group no entry holds yet is only kept while its plan executes. */
const ladderGroupState = (state: OwnedState | undefined, groupId: Hex): LadderGroupState => {
  const entry = state?.entries[midnightCommitmentId(groupId)];
  if (entry?.state === 'revoking')
    return entry.neutralizedAt === undefined ? 'withdrawing' : 'cancelled';
  if (entry?.state === 'exposed' || entry?.state === 'live')
    return entry.compensate ? 'withdrawing' : 'live';
  return 'pending';
};

/**
 * The maker's holdings from the kernel's entries and this run's publications. A publication whose
 * plan still executes is reserved while none of its groups is retired; once the plan ends it stays
 * only while the kernel holds its groups. Every unretired buy group the kernel holds reserves cash,
 * revoking ones and ones adopted from an earlier run included, though only this run's publications
 * name a quote: an adopted group is never part of a live book.
 * @param state - The kernel's state, or `undefined` before it is read.
 * @param publications - The publications this run submitted.
 * @returns The maker's ownership as world reads and preparations consume it.
 */
export const holdingsOf = (
  state: OwnedState | undefined,
  publications: readonly Publication[],
  {
    v0GroupIds,
    cache = new Map(),
    accepted = {},
  }: {
    /** Configured V0 bootstrap group ids, always counted as owned. */
    v0GroupIds: readonly Hex[];
    /** Groups decoded by earlier reads, trimmed to `state`'s entries; fresh per call by default. */
    cache?: GroupCache;
    /** Each ladder desk's settled components; none for a reader that decides nothing. */
    accepted?: WorldOwnership['accepted'];
  },
): WorldOwnership => {
  const groups = groupsOf(state, cache);
  const held = new Set(groups.filter((group) => group.state !== 'retired').map((g) => g.groupId));
  const retired = new Set(
    groups.filter((group) => group.state === 'retired').map((g) => g.groupId),
  );
  const executing = (intentId: string) => state?.plans[intentId]?.status === 'executing';
  const kept = (intentId: string, groupId: Hex) =>
    executing(intentId) ? !retired.has(lower(groupId)) : held.has(lower(groupId));
  const ladderPublications = publications.flatMap((publication) => {
    if (publication.workflow !== 'ladder') return [];
    const { intentId, deskId } = publication;
    const components = Object.fromEntries(
      Object.entries(publication.components).map(([componentId, component]) => [
        componentId,
        { ...component, funded: component.funded.filter((group) => kept(intentId, group.groupId)) },
      ]),
    );
    if (Object.values(components).every((component) => component.funded.length === 0)) return [];
    const status = executing(intentId) ? 'reserved' : 'confirmed';
    return [{ intentId, deskId, components, status } as const];
  });
  const ladderGroupStates = Object.fromEntries(
    durableLadderGroups(ladderPublications).map((group) => [
      group.groupId,
      ladderGroupState(state, group.groupId),
    ]),
  );
  const bootstrap = publications.flatMap((publication) =>
    publication.workflow === 'bootstrap' && kept(publication.intentId, publication.groupId)
      ? [publication]
      : [],
  );
  const kernelBootstrap = groups
    .filter((group) => group.workflow === 'bootstrap')
    .map((group) => group.groupId);
  return {
    ladderPublications,
    ladderGroupStates,
    accepted,
    bootstrapGroupIds: [
      ...new Set([
        ...v0GroupIds.map(lower),
        ...bootstrap.map((publication) => lower(publication.groupId)),
        ...kernelBootstrap,
      ]),
    ],
    bootstrapOffers: bootstrap.map((publication) => ({
      groupId: lower(publication.groupId),
      ...publication.offer,
    })),
    heldBuyGroups: heldOf(groups),
    retiredGroupIds: groups.filter(retiredUnitsCapped).map((group) => group.groupId),
  };
};

/**
 * The maker's ownership over the kernel's state and this run's publications, read on every call.
 * @param state - Reads the kernel's current state.
 * @param publications - Reads this run's publications.
 * @returns Live accessors.
 */
export const createQuoterOwnership = (
  state: () => OwnedState | undefined,
  publications: () => readonly Publication[],
  {
    v0GroupIds,
    cache = new Map(),
  }: {
    /** Configured V0 bootstrap group ids, always counted as owned. */
    v0GroupIds: readonly Hex[];
    /** Decoded groups shared by every accessor; only decoding is cached between calls. */
    cache?: GroupCache;
  },
): QuoterOwnership => {
  const current = () => holdingsOf(state(), publications(), { v0GroupIds, cache });
  return {
    current,
    ownedGroupIds: () => {
      const owned = current();
      return [
        ...new Set([
          ...owned.bootstrapGroupIds,
          ...durableLadderGroups(owned.ladderPublications).map((group) => lower(group.groupId)),
          ...groupsOf(state(), cache).map((group) => group.groupId),
        ]),
      ];
    },
    withdrawnGroupIds: () =>
      groupsOf(state(), cache)
        .filter((group) => group.state === 'revoking' || group.state === 'retired')
        .map((group) => group.groupId),
  };
};

/**
 * A market's own live book: the entries {@link liveMarketOf} counts for it. Withdraw-at-start
 * cancels the adopted ones it leaves out.
 * @param state - The kernel's state, or `undefined` before it is read.
 * @param key - The market's controller key.
 * @param cache - Groups decoded by earlier reads, trimmed to `state`'s entries.
 * @returns The market's exposed and live groups this run created; empty before state is read.
 */
export const liveViewOf = (
  state: KernelState | undefined,
  key: string,
  cache: GroupCache = new Map(),
): LiveView => {
  const entries = state?.entries ?? {};
  retainGroups(cache, entries);
  return {
    live: Object.values(entries).flatMap((entry) => {
      if (liveMarketOf(entry) !== key) return [];
      const [group] = kernelGroups([entry], cache);
      if (!group) return [];
      return [
        {
          id: entry.spec.id,
          detail: { groupId: group.groupId, buy: group.offers[0]?.buy ?? true },
        },
      ];
    }),
  };
};
