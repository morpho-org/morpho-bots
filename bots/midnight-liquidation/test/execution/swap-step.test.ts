import { describe, expect, it } from 'vitest';

import type { LiquidationPlan } from '../../src/sizing/plan';

import { ORACLE_PRICE_SCALE, WAD } from '../../src/constants';
import { expectedLoanOut } from '../../src/execution/swap-step';

describe('expectedLoanOut', () => {
  it('values a cap-binding seize-exact plan at the oracle price (pinned seizedAssets)', () => {
    // Seize-exact: a cap-binding plan pins `seizedAssets` directly (here 366, the contract-derived
    // seize for a ~1000-unit repay cap at price 3), so the reference output is just 366 × 3 = 1098.
    const plan: LiquidationPlan = {
      collateralIndex: 0,
      seizedAssets: 366n,
      repaidUnits: 0n,
      postMaturityMode: false,
      lif: (11n * WAD) / 10n,
      impliedSeizedAssets: 366n,
      impliedRepaidUnits: 999n,
      oraclePrice: ORACLE_PRICE_SCALE * 3n,
      swapFree: false,
    };
    expect(expectedLoanOut(plan)).toBe(1098n);
  });

  it('returns 0 when the oracle price is 0 (avoids a divide-by-zero)', () => {
    const plan: LiquidationPlan = {
      collateralIndex: 0,
      seizedAssets: 1000n,
      repaidUnits: 0n,
      postMaturityMode: false,
      lif: WAD,
      impliedSeizedAssets: 1000n,
      impliedRepaidUnits: 1000n,
      oraclePrice: 0n,
      swapFree: false,
    };
    expect(expectedLoanOut(plan)).toBe(0n);
  });
});
