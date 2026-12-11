import type { Address, Hex } from 'viem';

import { InvalidConfigError } from './errors';

type ApyRangePercent = { min: number; max: number };

/** Global default borrow-APY range (percent) when no vault or market override matches. */
export const DEFAULT_APY_RANGE: ApyRangePercent = { min: 3, max: 8 };

// These policy tables match keys exactly: use chain ID, then a checksummed vault address
// (viem `getAddress`) or a lowercase Market ID.

export const vaultApyRanges: Record<number, Record<Address, ApyRangePercent>> = {};

export const marketApyRanges: Record<number, Record<Hex, ApyRangePercent>> = {};

/** Throws {@link InvalidConfigError} on an inverted range — min ≥ max flips a market to allocate every pass. */
export const assertApyRangeValid = (range: ApyRangePercent, label: string): void => {
  if (!(range.min < range.max)) {
    throw new InvalidConfigError(
      `Inverted APY range for ${label}: min ${range.min} >= max ${range.max}`,
    );
  }
};

assertApyRangeValid(DEFAULT_APY_RANGE, 'DEFAULT_APY_RANGE');
for (const [chainId, table] of Object.entries(vaultApyRanges)) {
  for (const [vault, range] of Object.entries(table))
    assertApyRangeValid(range, `${chainId}/${vault}`);
}
for (const [chainId, table] of Object.entries(marketApyRanges)) {
  for (const [marketId, range] of Object.entries(table))
    assertApyRangeValid(range, `${chainId}/${marketId}`);
}

export const vaultMinApyDeltaBips: Record<number, Record<Address, number>> = {};

export const marketMinApyDeltaBips: Record<number, Record<Hex, number>> = {};

export const vaultMinUtilizationDeltaBips: Record<number, Record<Address, number>> = {};

/** Borrow-APY range for (vault, market); precedence: market override > vault override > default. */
export const resolveApyRange = (chainId: number, vault: Address, marketId: Hex): ApyRangePercent =>
  marketApyRanges[chainId]?.[marketId] ?? vaultApyRanges[chainId]?.[vault] ?? DEFAULT_APY_RANGE;

/** `apy-range` firing threshold (bips); precedence: market override > vault override > `fallback`. */
export const resolveMinApyDeltaBips = (
  chainId: number,
  vault: Address,
  { marketId, fallback }: { marketId: Hex; fallback: number },
): number =>
  marketMinApyDeltaBips[chainId]?.[marketId] ?? vaultMinApyDeltaBips[chainId]?.[vault] ?? fallback;

/** `equalize-utilizations` firing threshold (bips); precedence: vault override > `fallback`. */
export const resolveMinUtilizationDeltaBips = (
  chainId: number,
  vault: Address,
  fallback: number,
): number => vaultMinUtilizationDeltaBips[chainId]?.[vault] ?? fallback;
