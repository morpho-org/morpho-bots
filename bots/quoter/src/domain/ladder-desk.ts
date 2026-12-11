import type { Hex } from 'viem';

import { concat, keccak256 } from 'viem';

import type { ValidLadderConfig } from './ladder';

import { LadderConfigurationError } from '../errors';

/** The markets one ladder quotes together under one controller key. */
export type LadderDesk = Readonly<{ key: string; marketIds: readonly Hex[]; shared: boolean }>;

/**
 * The controller key of the ladder desk quoting `marketIds`.
 * @param marketIds - The desk's markets, in any order.
 * @returns `ladder:<market id>` for one market, the key an ordinary ladder has always had, or
 * `ladder:<keccak256 of the sorted lower-case ids>` for a shared lend budget, whatever their order.
 */
export const ladderDeskKey = (marketIds: readonly Hex[]): string => {
  const ids = marketIds.map((marketId) => marketId.toLowerCase() as Hex).toSorted();
  if (ids.length === 0 || new Set(ids).size !== ids.length) {
    throw new LadderConfigurationError('marketIds', 'must be distinct and nonempty');
  }
  return `ladder:${ids.length === 1 ? ids[0] : keccak256(concat(ids))}`;
};

/**
 * One desk per ordinary ladder market and one for every `sharedLendBudget` member, in the order
 * each first appears.
 * @param configs - Every validated ladder market config.
 * @returns The desks, each with its controller key and markets.
 * @throws `LadderConfigurationError` when exactly one config is a member.
 */
export const ladderDesks = (configs: readonly ValidLadderConfig[]): readonly LadderDesk[] => {
  const memberIds = configs
    .filter((config) => config.sharedLendBudget)
    .map((config) => config.marketId);
  if (memberIds.length === 1) {
    throw new LadderConfigurationError('sharedLendBudget', 'needs at least two members');
  }
  const desks: LadderDesk[] = [];
  for (const config of configs) {
    if (!config.sharedLendBudget) {
      desks.push({
        key: ladderDeskKey([config.marketId]),
        marketIds: [config.marketId],
        shared: false,
      });
    } else if (config.marketId === memberIds[0]) {
      desks.push({ key: ladderDeskKey(memberIds), marketIds: memberIds, shared: true });
    }
  }
  return desks;
};
