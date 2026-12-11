import type { Chain } from 'viem';

import { base, ethereum, robinhood } from './chains';
import { MissingBlockTimeError } from './errors';

export const BLOCK_TIME_MS: ReadonlyMap<number, number> = new Map([
  [ethereum.id, ethereum.blockTime],
  [base.id, base.blockTime],
  [robinhood.id, robinhood.blockTime],
]);

export const blockTimeMs = (chainId: number): number => {
  const ms = BLOCK_TIME_MS.get(chainId);
  if (ms === undefined) throw new MissingBlockTimeError(chainId);
  return ms;
};

export const blocksFor = (ms: number, chain: Pick<Chain, 'id'>, atLeast = 1): number =>
  Math.max(atLeast, Math.ceil(ms / blockTimeMs(chain.id)));
