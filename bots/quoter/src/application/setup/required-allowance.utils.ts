import { bigintMin } from '@repo/utils';

import type { LadderConfig } from '../../domain/ladder';
import type { BootstrapConfig } from '../../domain/position-bootstrap';

import { ladderDeskKey } from '../../domain/ladder-desk';

const bigintMax = (left: bigint, right: bigint) => (left > right ? left : right);

const cappedTotal = (cash: readonly bigint[], caps: readonly bigint[]) =>
  caps.length === 0
    ? 0n
    : bigintMin(
        cash.reduce((sum, amount) => sum + amount, 0n),
        caps.reduce(bigintMax),
      );

/** Configured ladder and bootstrap markets whose cash-side exposure bounds the approval floor. */
type RequiredAllowanceInputs = {
  /** Ladder markets; only the lend side spends allowance, so budgets and caps suffice. */
  ladder: readonly Pick<
    LadderConfig,
    | 'marketId'
    | 'higherRateBudgetAssets'
    | 'targetMarketExposureAssets'
    | 'maximumTotalExposureAssets'
    | 'sharedLendBudget'
  >[];
  /** Bootstrap markets; each offer spends allowance up to its market exposure cap. */
  bootstrap: readonly Pick<
    BootstrapConfig,
    'marketId' | 'offerSize' | 'creditTarget' | 'maximumMarketExposure' | 'maximumTotalExposure'
  >[];
};

/**
 * Computes the loan-asset allowance that funds one full deployment of configured buy exposure.
 * @param inputs - Ladder and bootstrap market configurations; an empty side contributes zero.
 * @returns The bigint allowance below which startup readiness warns.
 * @remarks Each ladder market contributes `min(higherRateBudgetAssets, targetMarketExposureAssets)`
 * — only the higher-rate side lends — and each bootstrap market contributes
 * `min(offerSize, creditTarget, maximumMarketExposure)`. Contributions sharing one `marketId` are
 * summed and capped by that market's loosest market-exposure bound, then the total is capped by
 * the loosest total-exposure bound, because both workflows reserve against the same portfolio.
 * `sharedLendBudget` members contribute their one budget once, capped by their loosest
 * market-exposure bound, since members that stop posting leave the loosest one able to bind.
 * Sizes are face credit (`maxUnits`), which bounds the cash a buy at a nonnegative rate spends.
 * Every buy fill draws an allowance down, rebuys after sells included; writers then size buys to
 * what remains, so this is a startup hint, not a floor.
 */
export const calculateRequiredAllowance = (inputs: RequiredAllowanceInputs): bigint => {
  const contributions = new Map<
    string,
    { cash: bigint[]; marketCaps: bigint[]; totalCap: bigint }
  >();
  const add = (
    key: string,
    cash: bigint,
    { marketCap, totalCap }: { marketCap: bigint; totalCap: bigint },
  ) => {
    const entry = contributions.get(key) ?? { cash: [], marketCaps: [], totalCap };
    entry.cash.push(cash);
    entry.marketCaps.push(marketCap);
    entry.totalCap = bigintMax(entry.totalCap, totalCap);
    contributions.set(key, entry);
  };
  const members = inputs.ladder.filter((market) => market.sharedLendBudget);
  const [member] = members;
  if (member !== undefined) {
    const marketCap = members.map((market) => market.targetMarketExposureAssets).reduce(bigintMax);
    add(
      ladderDeskKey(members.map((market) => market.marketId)),
      bigintMin(member.higherRateBudgetAssets, marketCap),
      { marketCap, totalCap: member.maximumTotalExposureAssets },
    );
  }
  for (const market of inputs.ladder.filter((market) => !market.sharedLendBudget)) {
    add(
      market.marketId,
      bigintMin(market.higherRateBudgetAssets, market.targetMarketExposureAssets),
      { marketCap: market.targetMarketExposureAssets, totalCap: market.maximumTotalExposureAssets },
    );
  }
  for (const market of inputs.bootstrap) {
    add(
      market.marketId,
      bigintMin(bigintMin(market.offerSize, market.creditTarget), market.maximumMarketExposure),
      { marketCap: market.maximumMarketExposure, totalCap: market.maximumTotalExposure },
    );
  }
  const markets = [...contributions.values()];
  return cappedTotal(
    markets.map((market) => cappedTotal(market.cash, market.marketCaps)),
    markets.map((market) => market.totalCap),
  );
};
